package main

var users = map[string]string{"alice": "secret", "bob": "hunter2"}

func Login(user, password string) bool {
	ok := users[user] == password
	Audit("login", user, ok)
	return ok
}
