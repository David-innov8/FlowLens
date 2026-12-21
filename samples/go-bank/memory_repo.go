package main

import "errors"

type MemoryRepo struct {
	balances map[string]int
}

func NewMemoryRepo() *MemoryRepo {
	return &MemoryRepo{balances: map[string]int{"alice": 100, "bob": 50}}
}

func (m *MemoryRepo) Balance(id string) int {
	return m.balances[id]
}

func (m *MemoryRepo) Debit(id string, amount int) error {
	if m.balances[id] < amount {
		return errors.New("insufficient funds")
	}
	m.balances[id] -= amount
	return nil
}

func (m *MemoryRepo) Credit(id string, amount int) {
	m.balances[id] += amount
}
