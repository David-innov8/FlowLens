package main

import "errors"

type AccountRepo interface {
	Balance(id string) int
	Debit(id string, amount int) error
	Credit(id string, amount int)
}

type TransferService struct {
	Repo AccountRepo
}

func (s *TransferService) Transfer(from, to string, amount int) error {
	if err := validate(from, to, amount); err != nil {
		return err
	}
	if err := s.Repo.Debit(from, amount); err != nil {
		Audit("transfer", from, false)
		return err
	}
	s.Repo.Credit(to, amount)
	Audit("transfer", from, true)
	return nil
}

func validate(from, to string, amount int) error {
	if amount <= 0 {
		return errors.New("amount must be positive")
	}
	if from == to {
		return errors.New("cannot transfer to the same account")
	}
	return nil
}
