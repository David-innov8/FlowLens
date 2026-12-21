package main

import (
	"log"
	"time"
)

type AuditEntry struct {
	Action string
	User   string
	OK     bool
	At     time.Time
}

var auditLog []AuditEntry

func Audit(action, user string, ok bool) {
	auditLog = append(auditLog, AuditEntry{Action: action, User: user, OK: ok, At: time.Now()})
	log.Printf("audit: %s by %s ok=%v", action, user, ok)
}
