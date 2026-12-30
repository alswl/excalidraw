// The frontend integration test builds this launcher against the pinned Go
// product. It serves the real coordinator on an ephemeral loopback port.
package main

import (
	"fmt"
	"log"
	"net"
	"net/http"

	"github.com/alswl/excalidraw-room-go/pkg/config"
	"github.com/alswl/excalidraw-room-go/pkg/server"
)

func main() {
	cfg, err := config.Load()
	if err != nil {
		log.Fatal(err)
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		log.Fatal(err)
	}
	app := server.New(cfg)
	defer app.Close()
	fmt.Printf("http://%s\n", listener.Addr())
	log.Fatal(http.Serve(listener, app.Handler))
}
