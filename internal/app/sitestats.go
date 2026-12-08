package app

import (
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// SiteStat 单个站点（主域名或 IP）的累计访问统计。
type SiteStat struct {
	Site           string   `json:"site"`
	Requests       uint64   `json:"requests"`
	Upload         uint64   `json:"upload"`
	Download       uint64   `json:"download"`
	Total          uint64   `json:"total"`
	ProxyRequests  uint64   `json:"proxyRequests"`
	DirectRequests uint64   `json:"directRequests"`
	RejectRequests uint64   `json:"rejectRequests"`
	LastSeen       string   `json:"lastSeen"`
	Hosts          []string `json:"hosts,omitempty"`
}

type trackedConn struct {
	up   uint64
	down uint64
}

// twoPartTLDs 与前端 connectionsStream.ts 保持一致的双段公共后缀表。
var twoPartTLDs = map[string]bool{
	"co.uk": true, "org.uk": true, "ac.uk": true,
	"com.cn": true, "org.cn": true, "net.cn": true, "gov.cn": true, "edu.cn": true,
	"com.hk": true, "com.tw": true, "co.jp": true, "ne.jp": true, "or.jp": true,
	"co.kr": true, "com.sg": true, "com.au": true, "com.br": true,
}

const (
	defaultMaxSites      = 2000
	siteStatsSaveGap     = 15 * time.Second
	siteHostSamplesLimit = 8
)

// siteStatsTracker 从每秒 /connections 快照增量累计每个站点的请求数与流量，
// 并定时 / 退出时原子持久化到 <dataDir>/site_stats.json。
type siteStatsTracker struct {
	mu        sync.Mutex
	filePath  string
	sites     map[string]*SiteStat
	active    map[string]trackedConn
	dirty     bool
	lastSaved time.Time
	maxSites  int
}

func newSiteStatsTracker(filePath string) *siteStatsTracker {
	t := &siteStatsTracker{
		filePath: filePath,
		sites:    map[string]*SiteStat{},
		active:   map[string]trackedConn{},
		maxSites: defaultMaxSites,
	}
	t.load()
	return t
}

func (t *siteStatsTracker) load() {
	if t.filePath == "" {
		return
	}
	data, err := os.ReadFile(t.filePath)
	if err != nil || len(data) == 0 {
		return
	}
	var list []SiteStat
	if err := json.Unmarshal(data, &list); err != nil {
		return
	}
	for i := range list {
		st := list[i]
		if st.Site == "" {
			continue
		}
		st.Total = st.Upload + st.Download
		cp := st
		if len(st.Hosts) > 0 {
			cp.Hosts = append([]string(nil), st.Hosts...)
		}
		t.sites[st.Site] = &cp
	}
}

// cleanHost 去掉端口号与尾点并转为小写（保留裸 IPv6）。
func cleanHost(host, destIP string) string {
	raw := strings.TrimSpace(host)
	if raw == "" {
		raw = strings.TrimSpace(destIP)
	}
	if raw == "" {
		return ""
	}
	if strings.HasPrefix(raw, "[") {
		if idx := strings.IndexByte(raw, ']'); idx != -1 {
			raw = raw[1:idx]
		}
	} else {
		first := strings.IndexByte(raw, ':')
		last := strings.LastIndexByte(raw, ':')
		if first != -1 && first == last {
			raw = raw[:first]
		}
	}
	return strings.TrimRight(strings.ToLower(strings.TrimSpace(raw)), ".")
}

// extractRootHost 将 host/destIP 归并为主域名（ab.chatgpt.com → chatgpt.com；IP 保持原样）。
func extractRootHost(host, destIP string) string {
	cleaned := cleanHost(host, destIP)
	if cleaned == "" {
		return ""
	}
	if net.ParseIP(cleaned) != nil || strings.Contains(cleaned, ":") || !strings.Contains(cleaned, ".") {
		return cleaned
	}
	parts := strings.Split(cleaned, ".")
	filtered := parts[:0]
	for _, p := range parts {
		if p != "" {
			filtered = append(filtered, p)
		}
	}
	if len(filtered) <= 2 {
		return strings.Join(filtered, ".")
	}
	tail2 := filtered[len(filtered)-2] + "." + filtered[len(filtered)-1]
	if twoPartTLDs[tail2] && len(filtered) >= 3 {
		return strings.Join(filtered[len(filtered)-3:], ".")
	}
	return strings.Join(filtered[len(filtered)-2:], ".")
}

// classifyChains 判定连接的路由类型（"direct" / "reject" / "proxy"）。
// mihomo 的 chains[0] 为叶出站（如 "DIRECT"、"REJECT" 或节点名）。
func classifyChains(chains []string) string {
	if len(chains) == 0 {
		return "direct"
	}
	leaf := strings.ToUpper(strings.TrimSpace(chains[0]))
	if leaf == "" || leaf == "DIRECT" {
		return "direct"
	}
	if strings.HasPrefix(leaf, "REJECT") {
		return "reject"
	}
	return "proxy"
}

func toUint64(v any) uint64 {
	switch x := v.(type) {
	case float64:
		if x > 0 {
			return uint64(x)
		}
	case float32:
		if x > 0 {
			return uint64(x)
		}
	case int64:
		if x > 0 {
			return uint64(x)
		}
	case int:
		if x > 0 {
			return uint64(x)
		}
	case uint64:
		return x
	case json.Number:
		if n, err := x.Int64(); err == nil && n > 0 {
			return uint64(n)
		}
	}
	return 0
}

func toStringSlice(v any) []string {
	switch x := v.(type) {
	case []string:
		return x
	case []any:
		out := make([]string, 0, len(x))
		for _, item := range x {
			if s, ok := item.(string); ok {
				out = append(out, s)
			}
		}
		return out
	}
	return nil
}

func addRouteCount(st *SiteStat, route string) {
	switch route {
	case "direct":
		st.DirectRequests++
	case "reject":
		st.RejectRequests++
	default:
		st.ProxyRequests++
	}
}

func appendHostSample(st *SiteStat, host string) {
	if host == "" || host == st.Site || len(st.Hosts) >= siteHostSamplesLimit {
		return
	}
	for _, h := range st.Hosts {
		if h == host {
			return
		}
	}
	st.Hosts = append(st.Hosts, host)
}

// RecordSnapshot 处理单次 /connections 快照，增量统计各站点的请求数与流量。
func (t *siteStatsTracker) RecordSnapshot(snapshot map[string]any) {
	if snapshot == nil {
		return
	}
	rawConns, _ := snapshot["connections"].([]any)

	var toPersist []SiteStat
	now := time.Now()
	nowStr := now.Format(time.RFC3339)

	t.mu.Lock()
	present := make(map[string]struct{}, len(rawConns))
	for _, raw := range rawConns {
		m, _ := raw.(map[string]any)
		if m == nil {
			continue
		}
		id, _ := m["id"].(string)
		if id == "" {
			continue
		}
		meta, _ := m["metadata"].(map[string]any)
		host, _ := meta["host"].(string)
		destIP, _ := meta["destinationIP"].(string)
		site := extractRootHost(host, destIP)
		if site == "" {
			continue
		}
		present[id] = struct{}{}

		up := toUint64(m["upload"])
		down := toUint64(m["download"])
		route := classifyChains(toStringSlice(m["chains"]))
		cleanSub := cleanHost(host, destIP)

		prev, seen := t.active[id]
		if !seen {
			st := t.getOrCreateLocked(site)
			st.Requests++
			addRouteCount(st, route)
			st.Upload += up
			st.Download += down
			st.Total = st.Upload + st.Download
			st.LastSeen = nowStr
			appendHostSample(st, cleanSub)
			t.active[id] = trackedConn{up: up, down: down}
			t.dirty = true
			continue
		}

		var dUp, dDown uint64
		if up > prev.up {
			dUp = up - prev.up
		}
		if down > prev.down {
			dDown = down - prev.down
		}
		t.active[id] = trackedConn{up: up, down: down}
		if dUp > 0 || dDown > 0 {
			st, existed := t.sites[site]
			if !existed {
				// 统计被清空后仍在活跃的连接产生新流量时，按 1 条新请求重建站点记录。
				st = t.getOrCreateLocked(site)
				st.Requests++
				addRouteCount(st, route)
			}
			st.Upload += dUp
			st.Download += dDown
			st.Total = st.Upload + st.Download
			st.LastSeen = nowStr
			appendHostSample(st, cleanSub)
			t.dirty = true
		}
	}

	for id := range t.active {
		if _, ok := present[id]; !ok {
			delete(t.active, id)
		}
	}

	t.pruneExcessLocked()
	if t.dirty && t.filePath != "" && now.Sub(t.lastSaved) >= siteStatsSaveGap {
		toPersist = t.sortedCopyLocked()
		t.lastSaved = now
		t.dirty = false
	}
	t.mu.Unlock()

	if toPersist != nil {
		_ = writeSiteStatsFile(t.filePath, toPersist)
	}
}

func (t *siteStatsTracker) getOrCreateLocked(site string) *SiteStat {
	st, ok := t.sites[site]
	if !ok {
		st = &SiteStat{Site: site}
		t.sites[site] = st
	}
	return st
}

func (t *siteStatsTracker) pruneExcessLocked() {
	if t.maxSites <= 0 || len(t.sites) <= t.maxSites {
		return
	}
	items := make([]*SiteStat, 0, len(t.sites))
	for _, st := range t.sites {
		items = append(items, st)
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].Total != items[j].Total {
			return items[i].Total < items[j].Total
		}
		return items[i].LastSeen < items[j].LastSeen
	})
	target := (t.maxSites * 9) / 10
	drop := len(items) - target
	for i := 0; i < drop; i++ {
		delete(t.sites, items[i].Site)
	}
	t.dirty = true
}

func (t *siteStatsTracker) sortedCopyLocked() []SiteStat {
	out := make([]SiteStat, 0, len(t.sites))
	for _, st := range t.sites {
		cp := *st
		if len(st.Hosts) > 0 {
			cp.Hosts = append([]string(nil), st.Hosts...)
		}
		out = append(out, cp)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Total != out[j].Total {
			return out[i].Total > out[j].Total
		}
		if out[i].Requests != out[j].Requests {
			return out[i].Requests > out[j].Requests
		}
		return out[i].Site < out[j].Site
	})
	return out
}

// Snapshot 返回按总流量降序排列的站点统计副本。
func (t *siteStatsTracker) Snapshot() []SiteStat {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.sortedCopyLocked()
}

// Clear 清空累计站点统计，但保留 t.active 字节基线，避免尚在运行的连接重复计入清零前流量。
func (t *siteStatsTracker) Clear() error {
	t.mu.Lock()
	t.sites = map[string]*SiteStat{}
	t.dirty = false
	t.lastSaved = time.Now()
	fp := t.filePath
	t.mu.Unlock()

	if fp == "" {
		return nil
	}
	return writeSiteStatsFile(fp, []SiteStat{})
}

// Flush 如有未落盘变更则立即持久化（应用退出时调用）。
func (t *siteStatsTracker) Flush() {
	t.mu.Lock()
	if !t.dirty || t.filePath == "" {
		t.mu.Unlock()
		return
	}
	toPersist := t.sortedCopyLocked()
	t.lastSaved = time.Now()
	t.dirty = false
	fp := t.filePath
	t.mu.Unlock()

	_ = writeSiteStatsFile(fp, toPersist)
}

func writeSiteStatsFile(filePath string, list []SiteStat) error {
	if err := os.MkdirAll(filepath.Dir(filePath), 0o755); err != nil {
		return err
	}
	data, err := json.Marshal(list)
	if err != nil {
		return err
	}
	tmp := filePath + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, filePath)
}
