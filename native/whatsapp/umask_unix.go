//go:build !windows

package main

import "syscall"

// Restrict downloaded files to the current user.
func restrictFiles() { syscall.Umask(0o077) }
