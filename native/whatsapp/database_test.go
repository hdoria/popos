package main

import (
	"bytes"
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"io"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/lib/pq"
	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
)

const (
	testNumber = "dfe251a3-b37f-4da9-bcae-e2e3d12c577a"
	testUser   = "wa_dfe251a3b37f4da9bcaee2e3d12c577a"
	testURL    = "postgresql://" + testUser + ":fixture%40value@db.example.com:5544/pilot"
)

func TestDatabaseConfig(t *testing.T) {
	t.Setenv("PGHOSTADDR", "192.0.2.1")
	t.Setenv("PGOPTIONS", "-c search_path=public")
	t.Setenv("PGSSLROOTCERT", "other.crt")
	cfg, err := databaseConfig(testURL+"?sslmode=disable", testNumber, "Pilot-1")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.User != testUser || cfg.Password != "fixture@value" || cfg.Host != "db.example.com" ||
		cfg.Port != 5544 || cfg.Database != "pilot" || cfg.SSLMode != pq.SSLModeDisable {
		t.Fatal("expected the explicit connection settings")
	}
	if cfg.Hostaddr.IsValid() || cfg.Options != "" || len(cfg.Runtime) != 1 ||
		cfg.Runtime["search_path"] != testUser {
		t.Fatal("the number alone must determine the search path")
	}
	if !strings.Contains(checkIdentity(cfg.Runtime["search_path"]), `FROM "`+testUser+`".session_identity`) {
		t.Fatal("identity must come from the verified schema")
	}
	cfg, err = databaseConfig("postgres://"+testUser+":fixture@db.example.com/pilot", testNumber, "pilot")
	if err != nil || cfg.Port != 5432 || cfg.SSLMode != pq.SSLModeVerifyFull || cfg.SSLRootCert != "system" {
		t.Fatal("expected the default port and verified TLS with system roots")
	}
	for _, mode := range []string{"verify-full", "verify-ca", "require"} {
		cfg, err := databaseConfig(testURL+"?sslmode="+mode, testNumber, "pilot")
		if err != nil || string(cfg.SSLMode) != mode || cfg.SSLRootCert != "system" {
			t.Errorf("%s must not pick up the user's root.crt", mode)
		}
	}
}

func TestInvalidConfigDoesNotEchoInputs(t *testing.T) {
	for _, number := range []string{"", strings.ToUpper(testNumber), strings.ReplaceAll(testNumber, "-", ""), testNumber + ",public", strings.Replace(testNumber, "-4da9", "-3da9", 1)} {
		if _, err := databaseConfig(testURL, number, "pilot"); err == nil {
			t.Error("invalid number accepted")
		}
	}
	for _, installation := range []string{"", "x y", "pilot/other", strings.Repeat("a", 65)} {
		if _, err := databaseConfig(testURL, testNumber, installation); err == nil {
			t.Error("invalid installation accepted")
		}
	}
	for i, raw := range []string{
		"", "host=localhost", "https://db.example.com", "postgres://db.example.com/pilot",
		"postgres://" + testUser + "@db.example.com/pilot", "postgres://" + testUser + ":fixture@db.example.com",
		strings.Replace(testURL, ":5544", ":65536", 1), strings.Replace(testURL, "%40", "%xx", 1),
		testURL + "?search_path=public", testURL + "?options=-c%20role%3Dadmin", testURL + "?sslmode=invalid",
		testURL + "?sslmode=disable&sslmode=verify-full", testURL + "?sslmode=require&role=other", testURL + "#ignored",
	} {
		if _, err := databaseConfig(raw, testNumber, "pilot"); !errors.Is(err, errDatabaseURL) || strings.Contains(err.Error(), "fixture") {
			t.Errorf("expected a generic error for URL case %d", i)
		}
	}
	for _, user := range []string{"app", testUser + "0"} {
		if _, err := databaseConfig(strings.Replace(testURL, testUser, user, 1), testNumber, "pilot"); err != errSessionRole {
			t.Error("expected the login for this number only")
		}
	}
}

func TestMissingChildURLAndTracingFailBeforeConnect(t *testing.T) {
	t.Setenv("PQGO_DEBUG", "")
	t.Setenv("TUCANO_DATABASE_URL", testURL)
	t.Setenv(databaseEnv, "")
	if _, err := openDB(t.Context(), testNumber, "pilot", func() {}); err != errDatabaseURL {
		t.Fatal("must not fall back to the application database")
	}
	t.Setenv("PQGO_DEBUG", "1")
	if _, err := openDB(t.Context(), testNumber, "pilot", func() {}); err == nil || err == errDatabaseURL {
		t.Fatal("must refuse PostgreSQL tracing before reading credentials")
	}
}

type fakeConn struct {
	postgresConn
	invalid  bool
	queryErr error
	pings    int
	pingErr  error
}

func (c *fakeConn) Close() error                       { return nil }
func (c *fakeConn) IsValid() bool                      { return !c.invalid }
func (c *fakeConn) ResetSession(context.Context) error { return nil }
func (c *fakeConn) Ping(context.Context) error {
	c.pings++
	return c.pingErr
}
func (c *fakeConn) QueryContext(context.Context, string, []driver.NamedValue) (driver.Rows, error) {
	return nil, c.queryErr
}

type countConnector struct {
	driver.Connector
	calls int
	conn  fakeConn
}

func (c *countConnector) Connect(context.Context) (driver.Conn, error) {
	c.calls++
	return &c.conn, nil
}

func TestNoReconnectWithoutLock(t *testing.T) {
	inner := &countConnector{}
	connector := singleSession{Connector: inner, onLoss: func() {}}
	if _, err := connector.Connect(t.Context()); err != nil {
		t.Fatal(err)
	}
	if _, err := connector.Connect(t.Context()); err == nil || inner.calls != 1 {
		t.Fatal("database/sql must never reach a second physical connection")
	}
}

type testDevices struct {
	devices  []*store.Device
	err      error
	clears   int
	clearErr error
}

func (db testDevices) GetAllDevices(context.Context) ([]*store.Device, error) {
	return db.devices, db.err
}

func (testDevices) NewDevice() *store.Device { panic("unexpected pairing attempt") }

func (db *testDevices) ClearUnlinked(context.Context) error {
	db.clears++
	return db.clearErr
}

func testDevice(user string) *store.Device {
	id := types.NewJID(user, types.DefaultUserServer)
	return &store.Device{ID: &id, Container: &store.NoopStore{}}
}

func TestBadDeviceReadRefusesStartupAndCommands(t *testing.T) {
	for name, db := range map[string]testDevices{
		"read failure": {err: errors.New(testURL)},
		"two links":    {devices: []*store.Device{testDevice("100"), testDevice("200")}},
		"invalid link": {devices: []*store.Device{{}}},
	} {
		t.Run(name, func(t *testing.T) {
			var events, logs bytes.Buffer
			logger, _ := newLogger(&logs, "debug")
			s := NewSession(t.Context(), NewWriter(&events), logger, &db)
			if ev, err := s.Ready(t.Context()); err == nil || ev.Event != "" || strings.Contains(err.Error(), "fixture") {
				t.Fatal("unsafe ready event or database error")
			}
			srv := NewServer(s.out, logger)
			register(srv, s, func() {})
			for _, cmd := range []string{"status", "connect", "contacts", "contact", "logout"} {
				line := `{"id":1,"cmd":"` + cmd + `","onlyLinked":true,"chat":"10000000"}`
				resp := srv.Dispatch(t.Context(), []byte(line))
				if resp.OK || resp.Error == nil || resp.Error.Code != codeFailed || strings.Contains(resp.Error.Message, "fixture") {
					t.Errorf("%s did not fail safely", cmd)
				}
			}
			if db.clears != 0 || events.Len() != 0 || strings.Contains(logs.String(), "fixture") {
				t.Fatal("unsafe cleanup, unexpected event or credentials in logs")
			}
			for _, dev := range db.devices {
				if dev.Deleted {
					t.Fatal("deleted device from an ambiguous store")
				}
			}
		})
	}
}

func TestUnlinkedAndLinkedSessions(t *testing.T) {
	logger, _ := newLogger(io.Discard, "none")
	db := &testDevices{}
	s := NewSession(t.Context(), NewWriter(io.Discard), logger, db)
	if ev, err := s.Ready(t.Context()); err != nil || ev.Event != "ready" || ev.Linked || db.clears != 1 {
		t.Fatal("a new session must clear residue before ready")
	}
	if res, err := s.Connect("", true); err != nil || res.Started || res.Linked || db.clears != 2 {
		t.Fatal("onlyLinked must clear residue and stay offline for an empty database")
	}

	dev := testDevice("100")
	db.clears = 0
	db.devices = []*store.Device{dev}
	if ev, err := s.Ready(t.Context()); err != nil || !ev.Linked || ev.Phone != "100" || db.clears != 0 {
		t.Fatal("expected the single linked number")
	}
	if status, err := s.Status(t.Context()); err != nil || !status.Linked || status.State != stateDisconnected {
		t.Fatal("expected linked status while offline")
	}
	if res, err := s.Logout(t.Context()); err != nil || res.Told || !dev.Deleted || db.clears != 1 {
		t.Fatal("offline logout must delete the verified device only")
	}
}

func TestDatabaseLossStopsClient(t *testing.T) {
	for name, tc := range map[string]struct {
		err     error
		invalid bool
	}{
		"retry":       {driver.ErrBadConn, false},
		"invalidated": {io.ErrUnexpectedEOF, true},
	} {
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			inner := &countConnector{}
			db := sql.OpenDB(&singleSession{Connector: inner, onLoss: cancel})
			defer db.Close()
			inner.conn.queryErr = errors.New("ordinary SQL error")
			if _, err := db.QueryContext(ctx, "SELECT"); err == nil || ctx.Err() != nil {
				t.Fatal("an ordinary SQL error must keep a valid session")
			}
			inner.conn.queryErr, inner.conn.invalid = tc.err, tc.invalid
			if _, err := db.QueryContext(ctx, "SELECT"); err == nil || ctx.Err() == nil || inner.calls != 1 {
				t.Fatal("must cancel immediately without a second PostgreSQL session")
			}
		})
	}
}

func TestConnectionDiscardStopsClient(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	inner := &countConnector{}
	db := sql.OpenDB(&singleSession{Connector: inner, onLoss: cancel})
	defer db.Close()
	conn, err := db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	// An error while consuming rows can invalidate the connection after QueryContext returned.
	inner.conn.invalid = true
	conn.Close()
	if ctx.Err() == nil || inner.calls != 1 {
		t.Fatal("discarding an invalid connection must stop the client")
	}
}

func TestPingBudgetStartsWhenConnectionBecomesFree(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		inner := &countConnector{}
		db := sql.OpenDB(&singleSession{Connector: inner, onLoss: cancel})
		db.SetMaxOpenConns(1)
		defer db.Close()
		defer cancel()
		conn, err := db.Conn(ctx)
		if err != nil {
			t.Fatal(err)
		}
		go watchDatabase(ctx, db, cancel)
		time.Sleep(16 * time.Second)
		synctest.Wait()
		if ctx.Err() != nil || inner.conn.pings != 0 {
			t.Fatal("an occupied connection must not fail the health check")
		}
		conn.Close()
		synctest.Wait()
		if ctx.Err() != nil || inner.conn.pings != 1 {
			t.Fatal("expected a ping once the connection is free")
		}
		inner.conn.pingErr = io.ErrUnexpectedEOF
		time.Sleep(5 * time.Second)
		synctest.Wait()
		if ctx.Err() == nil || inner.conn.pings != 2 {
			t.Fatal("a failed idle ping must stop the client")
		}
	})
}

func TestClearUnlinkedFailsClosed(t *testing.T) {
	var output bytes.Buffer
	logger, _ := newLogger(io.Discard, "none")
	db := &testDevices{clearErr: errors.New(testURL)}
	s := NewSession(t.Context(), NewWriter(&output), logger, db)
	if ev, err := s.Ready(t.Context()); err == nil || ev.Event != "" || strings.Contains(err.Error(), "fixture") {
		t.Fatal("must clear previous data before reporting ready")
	}
	for _, onlyLinked := range []bool{true, false} {
		if res, err := s.Connect("", onlyLinked); err == nil || res.Started || strings.Contains(err.Error(), "fixture") {
			t.Fatal("must clear previous data before continuing with an empty store")
		}
	}
	if _, err := s.Logout(t.Context()); err == nil || strings.Contains(err.Error(), "fixture") {
		t.Fatal("must also clear an already unlinked store")
	}
	if db.clears != 4 || output.Len() != 0 {
		t.Fatal("must not emit a successful event when cleanup failed")
	}
}

func TestRemoteLogoutCleanup(t *testing.T) {
	for _, clearErr := range []error{nil, errors.New(testURL)} {
		var output, logs bytes.Buffer
		logger, _ := newLogger(&logs, "debug")
		db := &testDevices{clearErr: clearErr}
		s := NewSession(t.Context(), NewWriter(&output), logger, db)
		cli := whatsmeow.NewClient(testDevice("100"), nil)
		s.cli = cli
		s.onEvent(cli, &events.LoggedOut{})
		s.onEvent(cli, &events.LoggedOut{}) // stale event
		if db.clears != 1 || cli.Store.Deleted || s.cli != nil || !strings.Contains(output.String(), `"loggedOut":true`) {
			t.Fatal("only the current logout may try cleanup, leaving device deletion to whatsmeow")
		}
		if (logs.Len() > 0) != (clearErr != nil) || strings.Contains(logs.String()+output.String(), "fixture") {
			t.Fatal("cleanup failure must warn without exposing credentials")
		}
	}
}
