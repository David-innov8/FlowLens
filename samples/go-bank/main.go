package main

import (
	"log"
	"net/http"
)

func main() {
	api := &API{Transfers: &TransferService{Repo: NewMemoryRepo()}}
	http.HandleFunc("/login", api.Login)
	http.HandleFunc("/transfer", api.Transfer)
	log.Fatal(http.ListenAndServe(":8080", nil))
}
