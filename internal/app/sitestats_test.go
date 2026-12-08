package app

import (
	"fmt"
	"path/filepath"
	"testing"
)

func TestExtractRootHost(t *testing.T) {
	cases := []struct {
		host, ip, want string
	}{
		{"ab.chatgpt.com:443", "", "chatgpt.com"},
		{"API.GitHub.COM.", "", "github.com"},
		{"news.bbc.co.uk:443", "", "bbc.co.uk"},
		{"static.360buyimg.com.cn", "", "360buyimg.com.cn"},
		{"", "139.224.116.135", "139.224.116.135"},
		{"[240e:47c:100::1]:443", "", "240e:47c:100::1"},
		{"240e:47c:100::1", "", "240e:47c:100::1"},
		{"localhost:8080", "", "localhost"},
		{"", "", ""},
	}
	for _, tc := range cases {
		if got := extractRootHost(tc.host, tc.ip); got != tc.want {
			t.Fatalf("extractRootHost(%q, %q) = %q, want %q", tc.host, tc.ip, got, tc.want)
		}
	}
}

func makeSnap(conns ...map[string]any) map[string]any {
	list := make([]any, 0, len(conns))
	for _, c := range conns {
		list = append(list, c)
	}
	return map[string]any{"connections": list}
}

func connItem(id, host, ip string, up, down float64, chains ...string) map[string]any {
	return map[string]any{
		"id":       id,
		"upload":   up,
		"download": down,
		"chains":   chains,
		"metadata": map[string]any{
			"host":          host,
			"destinationIP": ip,
		},
	}
}

func TestSiteStatsAccumulationAndPersistence(t *testing.T) {
	dir := t.TempDir()
	fp := filepath.Join(dir, "site_stats.json")
	tr := newSiteStatsTracker(fp)

	// 第 1 帧：两条 chatgpt.com 子域连接 + 一条 baidu.com 直连
	tr.RecordSnapshot(makeSnap(
		connItem("c1", "chatgpt.com", "", 100, 500, "node-a", "🚀 节点选择"),
		connItem("c2", "ab.chatgpt.com", "", 50, 200, "node-a", "🚀 节点选择"),
		connItem("c3", "www.baidu.com", "", 20, 80, "DIRECT"),
	))

	// 第 2 帧：c1 增长，c2 已关闭（不应回退统计）
	tr.RecordSnapshot(makeSnap(
		connItem("c1", "chatgpt.com", "", 250, 900, "node-a", "🚀 节点选择"),
		connItem("c3", "www.baidu.com", "", 20, 80, "DIRECT"),
	))

	list := tr.Snapshot()
	if len(list) != 2 {
		t.Fatalf("期望 2 个站点，实际 %+v", list)
	}
	if list[0].Site != "chatgpt.com" || list[0].Requests != 2 || list[0].ProxyRequests != 2 ||
		list[0].Upload != 300 || list[0].Download != 1100 || list[0].Total != 1400 {
		t.Fatalf("chatgpt.com 统计不符: %+v", list[0])
	}
	if len(list[0].Hosts) != 1 || list[0].Hosts[0] != "ab.chatgpt.com" {
		t.Fatalf("子域样本异常: %+v", list[0].Hosts)
	}
	if list[1].Site != "baidu.com" || list[1].Requests != 1 || list[1].DirectRequests != 1 || list[1].Total != 100 {
		t.Fatalf("baidu.com 统计不符: %+v", list[1])
	}

	// Flush + 重新加载
	tr.Flush()
	tr2 := newSiteStatsTracker(fp)
	list2 := tr2.Snapshot()
	if len(list2) != 2 || list2[0].Total != 1400 || list2[0].Requests != 2 {
		t.Fatalf("持久化重载不符: %+v", list2)
	}

	// Clear 保留活跃连接基线：仍在活跃的 c1 若未增长不应把之前的 250/900 重算进去
	if err := tr.Clear(); err != nil {
		t.Fatal(err)
	}
	if got := tr.Snapshot(); len(got) != 0 {
		t.Fatalf("清空后应为空: %+v", got)
	}
	tr.RecordSnapshot(makeSnap(
		connItem("c1", "chatgpt.com", "", 250, 900, "node-a", "🚀 节点选择"),
	))
	if got := tr.Snapshot(); len(got) != 0 {
		t.Fatalf("无新增字节的活跃连接不应重计: %+v", got)
	}
	// 新增流量时仅记新增增量
	tr.RecordSnapshot(makeSnap(
		connItem("c1", "chatgpt.com", "", 300, 1000, "node-a", "🚀 节点选择"),
	))
	got := tr.Snapshot()
	if len(got) != 1 || got[0].Upload != 50 || got[0].Download != 100 || got[0].Total != 150 || got[0].Requests != 1 {
		t.Fatalf("清空后增量统计不符: %+v", got)
	}
}

func TestSiteStatsCapPruning(t *testing.T) {
	tr := newSiteStatsTracker("")
	tr.maxSites = 10
	conns := make([]map[string]any, 0, 15)
	for i := 0; i < 15; i++ {
		conns = append(conns, connItem(
			fmt.Sprintf("id-%d", i),
			fmt.Sprintf("www.site%02d.com", i),
			"",
			uint64ToF(uint64(i+1)),
			uint64ToF(uint64((i+1)*10)),
			"DIRECT",
		))
	}
	tr.RecordSnapshot(makeSnap(conns...))
	got := tr.Snapshot()
	if len(got) > 10 || len(got) == 0 {
		t.Fatalf("裁剪后数量异常: len=%d", len(got))
	}
	// 流量最大的 site14.com 必须保留
	if got[0].Site != "site14.com" {
		t.Fatalf("裁剪后头名异常: %+v", got[0])
	}
}

func uint64ToF(v uint64) float64 { return float64(v) }
