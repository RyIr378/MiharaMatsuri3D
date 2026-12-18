// Double-click launcher: serves the web/ folder on this computer only and opens the browser.
//
//	Windows: Start-Windows.exe   Mac: Start-Mac.command   (others: go run ./server)
//
// Flags: -port 8730 (first free port from here), -lan (let other PCs on the same network open it), -noopen
package main

import (
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

func findWeb() string {
	var starts []string
	if exe, err := os.Executable(); err == nil {
		if real, err := filepath.EvalSymlinks(exe); err == nil {
			exe = real
		}
		starts = append(starts, filepath.Dir(exe))
	}
	if wd, err := os.Getwd(); err == nil {
		starts = append(starts, wd)
	}
	for _, s := range starts {
		for d, i := s, 0; i < 4; d, i = filepath.Dir(d), i+1 {
			if st, err := os.Stat(filepath.Join(d, "web", "index.html")); err == nil && !st.IsDir() {
				return filepath.Join(d, "web")
			}
		}
	}
	return ""
}

func openBrowser(url string) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	case "darwin":
		cmd = exec.Command("open", url)
	default:
		cmd = exec.Command("xdg-open", url)
	}
	_ = cmd.Start()
}

func waitKey() {
	fmt.Println("\nEnterキーを押すと閉じます。")
	var s string
	fmt.Scanln(&s)
}

func main() {
	port := flag.Int("port", 8730, "port")
	lan := flag.Bool("lan", false, "allow other computers on the same network")
	noopen := flag.Bool("noopen", false, "do not open the browser")
	flag.Parse()

	web := findWeb()
	if web == "" {
		fmt.Println("web フォルダが見つかりません。ダウンロードしたフォルダの中から起動してください。")
		waitKey()
		os.Exit(1)
	}
	host := "127.0.0.1"
	if *lan {
		host = "0.0.0.0"
	}
	var ln net.Listener
	var err error
	p := *port
	for ; p < *port+30; p++ {
		if ln, err = net.Listen("tcp", fmt.Sprintf("%s:%d", host, p)); err == nil {
			break
		}
	}
	if ln == nil {
		fmt.Println("使えるポートが見つかりませんでした:", err)
		waitKey()
		os.Exit(1)
	}
	fs := http.FileServer(http.Dir(web))
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-cache")
		if strings.HasSuffix(r.URL.Path, ".js") {
			w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		}
		fs.ServeHTTP(w, r)
	})
	url := fmt.Sprintf("http://localhost:%d/", p)
	fmt.Println("三原まつり 人の流れシミュレーター を起動しました。")
	fmt.Println("ブラウザが開かないときは、次のアドレスを開いてください:", url)
	if *lan {
		fmt.Println("同じネットワークの他のパソコンからも開けます（このパソコンのIPアドレス:" + fmt.Sprint(p) + "）。")
	}
	fmt.Println("この画面を閉じると終了します。")
	if !*noopen {
		go func() { time.Sleep(400 * time.Millisecond); openBrowser(url) }()
	}
	if err := http.Serve(ln, handler); err != nil {
		fmt.Println("エラー:", err)
		waitKey()
	}
}
