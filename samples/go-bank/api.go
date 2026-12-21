package main

import (
	"net/http"
	"strconv"
)

type API struct {
	Transfers *TransferService
}

func (a *API) Login(w http.ResponseWriter, r *http.Request) {
	if !Login(r.FormValue("user"), r.FormValue("password")) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	w.Write([]byte("ok"))
}

func (a *API) Transfer(w http.ResponseWriter, r *http.Request) {
	amount, err := strconv.Atoi(r.FormValue("amount"))
	if err != nil {
		http.Error(w, "bad amount", http.StatusBadRequest)
		return
	}
	if err := a.Transfers.Transfer(r.FormValue("from"), r.FormValue("to"), amount); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	w.Write([]byte("ok"))
}
