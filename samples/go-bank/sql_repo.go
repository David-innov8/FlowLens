package main

import "fmt"

// SQLRepo pretends to be a database repo so AccountRepo has two implementations.
type SQLRepo struct {
	queries []string
}

func (s *SQLRepo) Balance(id string) int {
	s.exec("SELECT balance FROM accounts WHERE id = ?", id)
	return 0
}

func (s *SQLRepo) Debit(id string, amount int) error {
	s.exec("UPDATE accounts SET balance = balance - ? WHERE id = ?", amount, id)
	return nil
}

func (s *SQLRepo) Credit(id string, amount int) {
	s.exec("UPDATE accounts SET balance = balance + ? WHERE id = ?", amount, id)
}

func (s *SQLRepo) exec(query string, args ...any) {
	s.queries = append(s.queries, fmt.Sprint(query, args))
}
