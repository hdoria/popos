// tucano-whatsapp links one WhatsApp number to Tucano as a linked device (by QR code or pairing
// code) and speaks newline-delimited JSON over stdin/stdout: requests in, one response each, and
// events out. See PROTOCOL.md. stdout carries the protocol and nothing else; logs go to stderr.
//
//	tucano-whatsapp -number <uuid> -installation <id> [-log-level warn] [-device-name Tucano]
//
// It exits cleanly when stdin ends, on SIGINT/SIGTERM, or on a `shutdown` request.
package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"runtime/debug"
	"sync"
	"syscall"
	"time"

	"go.mau.fi/whatsmeow/store"
)

const version = "0.1.0"

func whatsmeowVersion() string {
	if bi, ok := debug.ReadBuildInfo(); ok {
		for _, d := range bi.Deps {
			if d.Path == "go.mau.fi/whatsmeow" {
				return d.Version
			}
		}
	}
	return "unknown"
}

func main() {
	number := flag.String("number", "", "the lowercase UUID of this link")
	installation := flag.String("installation", "", "the installation id")
	level := flag.String("log-level", "warn", "debug, info, warn, error or none (logs go to stderr)")
	deviceName := flag.String("device-name", "Tucano", "the name the phone shows under linked devices")
	showVersion := flag.Bool("version", false, "print the version and exit")
	flag.Parse()
	if flag.NArg() != 0 {
		flag.Usage()
		os.Exit(2)
	}
	if *showVersion {
		fmt.Printf("tucano-whatsapp %s (whatsmeow %s)\n", version, whatsmeowVersion())
		return
	}
	// The protocol keeps the real stdout; anything else that prints lands on stderr.
	protocol := os.Stdout
	os.Stdout = os.Stderr
	os.Exit(run(protocol, *number, *installation, *level, *deviceName))
}

func run(protocol *os.File, number, installation, level, deviceName string) int {
	restrictFiles()
	logger, err := newLogger(os.Stderr, level)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 2
	}
	root, cancel := context.WithCancel(context.Background())
	defer cancel()

	store.DeviceProps.Os = &deviceName
	startup, finishStartup := context.WithTimeout(root, 12*time.Second)
	defer finishStartup()
	db, err := openDB(startup, number, installation, cancel)
	if err != nil {
		logger.Errorf("%v", err)
		return 1
	}
	defer db.Close()
	devices, err := sessionStore(startup, db)
	if err != nil {
		logger.Errorf("%v", err)
		return 1
	}

	out := NewWriter(protocol)
	session := NewSession(root, out, logger, devices)
	srv := NewServer(out, logger)

	var once sync.Once
	stopped := make(chan struct{})
	stop := func() { once.Do(func() { close(stopped) }) }
	register(srv, session, stop)

	ready, err := session.Ready(startup)
	finishStartup()
	if err != nil {
		logger.Errorf("%v", err)
		return 1
	}
	if err := out.Send(ready); err != nil {
		logger.Errorf("could not write to stdout: %v", err)
		return 1
	}

	inputDone := make(chan error, 1)
	go func() { inputDone <- srv.Serve(root, os.Stdin) }()

	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)

	go watchDatabase(root, db, cancel)
	select {
	case <-root.Done():
	case err := <-inputDone:
		if err != nil {
			logger.Warnf("stdin: %v", err)
		}
	case sig := <-signals:
		logger.Infof("got %v, stopping", sig)
	case <-stopped:
	}

	// Even during a normal shutdown, stop draining requests if we lose the lock.
	if root.Err() == nil {
		wait, cancelWait := context.WithTimeout(root, 5*time.Second)
		srv.Wait(wait)
		cancelWait()
	}
	if root.Err() != nil {
		logger.Errorf("lost the session database connection")
		return 1
	}
	session.Close()
	cancel()
	return 0
}
