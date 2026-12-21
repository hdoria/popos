package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/lib/pq"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/store/sqlstore"
)

const databaseEnv = "TUCANO_WHATSAPP_DATABASE_URL"

var (
	numberID       = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	installationID = regexp.MustCompile(`^[A-Za-z0-9-]{1,64}$`)
	errDatabaseURL = errors.New("missing or invalid " + databaseEnv)
	errSessionRole = errors.New("could not verify the session database role and schema")
)

// Build the driver's configuration explicitly. Inherited PG* settings, a service file or URL
// options must never choose the login, the database or a different search path for this child.
func databaseConfig(raw, number, installation string) (pq.Config, error) {
	if !numberID.MatchString(number) || !installationID.MatchString(installation) {
		return pq.Config{}, errors.New("invalid -number or -installation")
	}
	schema := "wa_" + strings.ReplaceAll(number, "-", "")
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") || u.Hostname() == "" ||
		u.User.Username() == "" || len(u.Path) < 2 || u.Fragment != "" {
		return pq.Config{}, errDatabaseURL
	}
	if u.User.Username() != schema {
		return pq.Config{}, errSessionRole
	}
	password, _ := u.User.Password()
	if password == "" || strings.ContainsRune(u.User.Username()+password+u.Path, 0) {
		return pq.Config{}, errDatabaseURL
	}
	port := uint64(5432)
	if u.Port() != "" {
		port, err = strconv.ParseUint(u.Port(), 10, 16)
		if err != nil || port == 0 {
			return pq.Config{}, errDatabaseURL
		}
	}
	query, err := url.ParseQuery(u.RawQuery)
	if err != nil || (len(query) != 0 && (len(query) != 1 || len(query["sslmode"]) != 1)) {
		return pq.Config{}, errDatabaseURL
	}
	mode := pq.SSLMode(query.Get("sslmode"))
	switch mode {
	case "":
		mode = pq.SSLModeVerifyFull
	case pq.SSLModeDisable, pq.SSLModeRequire, pq.SSLModeVerifyCA, pq.SSLModeVerifyFull:
	default:
		return pq.Config{}, errDatabaseURL
	}
	return pq.Config{
		User: u.User.Username(), Password: password, Host: u.Hostname(), Port: uint16(port), Database: u.Path[1:],
		SSLMode: mode, SSLSNI: true, SSLRootCert: "system", // lib/pq can find ~/.postgresql/root.crt even without HOME.
		ClientEncoding: "UTF8", Datestyle: "ISO, MDY", ConnectTimeout: 5 * time.Second,
		Runtime: map[string]string{"search_path": schema},
	}, nil
}

// The advisory lock and identity check belong to a physical PostgreSQL session. Never let
// database/sql retry a command on a new, unlocked connection. The parent restarts this process.
type singleSession struct {
	driver.Connector
	opened atomic.Bool
	onLoss context.CancelFunc
}

func (s *singleSession) Connect(ctx context.Context) (driver.Conn, error) {
	if s.opened.Swap(true) {
		return nil, errors.New("session database connection lost")
	}
	conn, err := s.Connector.Connect(ctx)
	if err != nil {
		return nil, err
	}
	pg, ok := conn.(postgresConn)
	if !ok {
		conn.Close()
		return nil, errors.New("unsupported PostgreSQL driver")
	}
	return &lockedConn{postgresConn: pg, onLoss: s.onLoss}, nil
}

// Keep all optional database/sql interfaces implemented by lib/pq.
type postgresConn interface {
	driver.Conn
	driver.ConnBeginTx
	driver.ConnPrepareContext
	driver.Execer
	driver.ExecerContext
	driver.NamedValueChecker
	driver.Pinger
	driver.Queryer
	driver.QueryerContext
	driver.SessionResetter
	driver.Validator
}

type lockedConn struct {
	postgresConn
	onLoss context.CancelFunc
}

// database/sql discards the only connection on ErrBadConn or failed validation.
// When shutting down normally the same cancellation is harmless.
func (c *lockedConn) Close() error {
	c.onLoss()
	return c.postgresConn.Close()
}

// A transaction can retain the broken connection until rollback.
func (c *lockedConn) checkError(err error) {
	if err != nil && (errors.Is(err, driver.ErrBadConn) || !c.IsValid()) {
		c.onLoss()
	}
}

func (c *lockedConn) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	rows, err := c.postgresConn.QueryContext(ctx, query, args)
	c.checkError(err)
	return rows, err
}

func (c *lockedConn) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	result, err := c.postgresConn.ExecContext(ctx, query, args)
	c.checkError(err)
	return result, err
}

// Wait for the sole connection off the main loop. The timeout measures the
// round trip to PostgreSQL, never the time spent waiting for other work.
func watchDatabase(ctx context.Context, db *sql.DB, onLoss context.CancelFunc) {
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			conn, err := db.Conn(ctx)
			if err == nil {
				check, done := context.WithTimeout(ctx, 5*time.Second)
				err = conn.PingContext(check)
				done()
				conn.Close()
			}
			if err != nil {
				onLoss()
				return
			}
		}
	}
}

// Recheck the grants from provisionLink at startup, including changes since provisioning.
const checkRole = `
SELECT current_user = session_user AND current_schema() = n.nspname
	AND r.rolname = n.nspname AND r.rolcanlogin
	AND current_setting('search_path') = n.nspname::text
	AND NOT current_setting('transaction_read_only')::boolean
	AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
	AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members WHERE member = r.oid OR roleid = r.oid)
	AND NOT has_database_privilege(current_database(), 'CREATE')
	AND n.nspowner <> r.oid AND has_schema_privilege(n.oid, 'CREATE')
	AND NOT EXISTS (
		SELECT FROM pg_catalog.pg_namespace other
		WHERE other.oid <> n.oid AND (has_schema_privilege(other.oid, 'CREATE')
			OR (other.nspname ~ '^wa_' AND has_schema_privilege(other.oid, 'USAGE')))
	)
	AND NOT EXISTS (
		SELECT FROM pg_catalog.pg_class t JOIN pg_catalog.pg_namespace ns ON ns.oid = t.relnamespace
		WHERE ns.nspname IN ('public', 'meta') AND t.relkind IN ('r', 'p', 'v', 'm')
			AND (has_table_privilege(t.oid, 'DELETE, TRUNCATE, TRIGGER')
				OR has_any_column_privilege(t.oid, 'SELECT, INSERT, UPDATE, REFERENCES'))
	)
	AND NOT EXISTS (
		SELECT FROM pg_catalog.pg_class t
		WHERE t.relnamespace = n.oid AND t.relname ~ '^whatsmeow_' AND t.relkind IN ('r', 'p', 'v', 'm')
			AND (t.relrowsecurity OR NOT has_table_privilege(t.oid, 'SELECT')
				OR NOT has_table_privilege(t.oid, 'INSERT') OR NOT has_table_privilege(t.oid, 'UPDATE')
				OR NOT has_table_privilege(t.oid, 'DELETE'))
	)
	AND c.relowner <> r.oid AND c.relkind = 'r' AND NOT c.relrowsecurity
	AND has_table_privilege(c.oid, 'SELECT')
	AND NOT has_table_privilege(c.oid, 'DELETE, TRUNCATE, TRIGGER, SELECT WITH GRANT OPTION')
	AND NOT has_any_column_privilege(c.oid, 'INSERT, UPDATE, REFERENCES')
FROM pg_catalog.pg_roles r
JOIN pg_catalog.pg_namespace n ON n.nspname = $1
JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = 'session_identity'
WHERE r.rolname = current_user`

func checkIdentity(schema string) string {
	return `
SELECT count(*) = 1 AND count(*) FILTER (WHERE installation_id = $1 AND number_id = $2) = 1
FROM ` + pq.QuoteIdentifier(schema) + `.session_identity`
}

const lockNumber = `SELECT pg_try_advisory_lock(hashtextextended(current_schema()::text, 0))`

func openDB(ctx context.Context, number, installation string, onLoss context.CancelFunc) (*sql.DB, error) {
	if os.Getenv("PQGO_DEBUG") == "1" {
		return nil, errors.New("PostgreSQL protocol tracing is not allowed")
	}
	cfg, err := databaseConfig(os.Getenv(databaseEnv), number, installation)
	if err != nil {
		return nil, err
	}
	connector, err := pq.NewConnectorConfig(cfg)
	if err != nil {
		return nil, errDatabaseURL
	}
	db := sql.OpenDB(&singleSession{Connector: connector, onLoss: onLoss})
	db.SetMaxOpenConns(1)
	schema := cfg.Runtime["search_path"]
	var ok bool
	if err := db.QueryRowContext(ctx, checkRole, schema).Scan(&ok); err != nil || !ok {
		db.Close()
		return nil, errSessionRole
	}
	if err := db.QueryRowContext(ctx, checkIdentity(schema), installation, number).Scan(&ok); err != nil || !ok {
		db.Close()
		return nil, errors.New("could not verify the session identity")
	}
	if err := db.QueryRowContext(ctx, lockNumber).Scan(&ok); err != nil || !ok {
		db.Close()
		return nil, errors.New("could not lock the session database for this number")
	}
	return db, nil
}

type linkStore struct {
	mu        sync.Mutex
	db        *sql.DB
	container *sqlstore.Container
}

func sessionStore(ctx context.Context, db *sql.DB) (*linkStore, error) {
	sqlstore.PostgresArrayWrapper = pq.Array
	container := sqlstore.NewWithDB(db, "postgres", nil)
	if err := container.Upgrade(ctx); err != nil {
		return nil, errors.New("could not upgrade the session database")
	}
	return &linkStore{db: db, container: container}, nil
}

func (s *linkStore) GetAllDevices(ctx context.Context) ([]*store.Device, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.container.GetAllDevices(ctx)
}

func (s *linkStore) NewDevice() *store.Device {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.container.NewDevice()
}

// These two tables have no FK to whatsmeow_device. Recheck under a write
// barrier before deleting anything, even if the caller just saw zero devices.
func (s *linkStore) ClearUnlinked(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, "LOCK TABLE whatsmeow_device IN SHARE MODE"); err != nil {
		return err
	}
	var empty bool
	if err := tx.QueryRowContext(ctx, "SELECT NOT EXISTS (SELECT FROM whatsmeow_device)").Scan(&empty); err != nil {
		return err
	}
	if !empty {
		return errors.New("expected an unlinked session")
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM whatsmeow_lid_map; DELETE FROM whatsmeow_privacy_tokens"); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	// A new container also forgets the old in-memory LID cache.
	s.container = sqlstore.NewWithDB(s.db, "postgres", nil)
	return nil
}
