package main

func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /wallets/{id}", api.GetWallet)
	r := gin.Default()
	r.POST("/transfers", createTransfer)
}
