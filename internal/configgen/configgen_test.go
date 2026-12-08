package configgen

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/hub/executor"
	"github.com/ulikunitz/xz"

	"kunpeng/internal/nodelink"

	"go.yaml.in/yaml/v3"
)

const sampleSubscription = `# comment
port: 7890
proxies:
  - name: "🇭🇰 香港 IEPL 01"
    type: ss
    server: hk1.example.com
    port: 8388
    cipher: aes-128-gcm
    password: "pass:word"
  - name: '🇯🇵 日本 [B]:02'
    type: vmess
    server: jp1.example.com
    port: 443
    uuid: 00000000-0000-0000-0000-000000000000
    alterId: 0
    cipher: auto
rules:
  - MATCH,DIRECT
`

// releaseGeo 把仓库内压缩 geodata 解压并拷进临时目录。
// DNS fallback-filter(geoip) 会让 ParseWithBytes 预加载 MMDB——生产路径
// 由 app.releaseGeodata 先释放，测试同样先释放，否则会去 GitHub 下载超时。
func releaseGeo(t *testing.T, dir string) {
	t.Helper()
	for _, f := range []string{"GEOIP.metadb", "GEOSITE.dat"} {
		src := filepath.Join("../../assets/geodata", f+".xz")
		compressed, err := os.ReadFile(src)
		if err != nil {
			t.Skipf("缺少 %s: %v", src, err)
		}
		xr, err := xz.NewReader(bytes.NewReader(compressed))
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(xr)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, f), data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

// TestGenerateAndParse 验证生成的 runtime.yaml 能被 mihomo ParseWithBytes 接受
// （direct 模式，不含 GEOSITE/GEOIP 规则，但 DNS fallback-filter 需要 MMDB）。
func TestGenerateAndParse(t *testing.T) {
	dir := t.TempDir()
	releaseGeo(t, dir)
	constant.SetHomeDir(dir) // 隔离 mihomo 全局路径
	raw, err := Generate([]byte(sampleSubscription), Options{
		MixedPort: 17891,
		Mode:      "direct",
		Secret:    "unit-secret",
	})
	if err != nil {
		t.Fatalf("Generate: %v", err)
	}
	if _, err := executor.ParseWithBytes(raw); err != nil {
		t.Fatalf("mihomo ParseWithBytes 拒绝生成的配置: %v\nconfig:\n%s", err, raw)
	}

	// 结构断言
	var cfg struct {
		MixedPort          int              `yaml:"mixed-port"`
		ExternalController string           `yaml:"external-controller"`
		Secret             string           `yaml:"secret"`
		Mode               string           `yaml:"mode"`
		Proxies            []map[string]any `yaml:"proxies"`
		ProxyGroups        []struct {
			Name    string   `yaml:"name"`
			Type    string   `yaml:"type"`
			Proxies []string `yaml:"proxies"`
		} `yaml:"proxy-groups"`
		DNS struct {
			ProxyServerNameserver []string          `yaml:"proxy-server-nameserver"`
			NameserverPolicy      map[string]string `yaml:"nameserver-policy"`
		} `yaml:"dns"`
		Rules []string `yaml:"rules"`
	}
	if err := yaml.Unmarshal(raw, &cfg); err != nil {
		t.Fatal(err)
	}
	if cfg.MixedPort != 17891 || cfg.ExternalController != "127.0.0.1:9097" ||
		cfg.Secret != "unit-secret" || cfg.Mode != "direct" {
		t.Fatalf("基础字段不符: %+v", cfg)
	}
	if len(cfg.Proxies) != 2 {
		t.Fatalf("节点数不符: %d", len(cfg.Proxies))
	}
	if len(cfg.ProxyGroups) != 3 ||
		cfg.ProxyGroups[0].Name != GroupSelect || cfg.ProxyGroups[1].Name != GroupAuto || cfg.ProxyGroups[2].Name != "GLOBAL" {
		t.Fatalf("策略组不符: %+v", cfg.ProxyGroups)
	}
	// 含特殊字符的节点名必须完整保留
	if len(cfg.ProxyGroups[1].Proxies) != 2 ||
		cfg.ProxyGroups[1].Proxies[1] != "🇯🇵 日本 [B]:02" {
		t.Fatalf("节点名丢失或被改写: %v", cfg.ProxyGroups[1].Proxies)
	}
	if len(cfg.DNS.ProxyServerNameserver) == 0 {
		t.Fatal("proxy-server-nameserver 不能为空")
	}
	for _, ns := range cfg.DNS.ProxyServerNameserver {
		if !strings.HasPrefix(ns, "https://") {
			t.Fatalf("proxy-server-nameserver 应全部为加密 DoH（防 UDP 抢答污染），实际含: %q", ns)
		}
	}
	if cfg.DNS.NameserverPolicy["+.local"] != "system" || cfg.DNS.NameserverPolicy["+.lan"] != "system" {
		t.Fatalf("nameserver-policy 缺少内网域名直连 system 策略: %+v", cfg.DNS.NameserverPolicy)
	}
}

// TestRuleModeRules rule 模式必须包含 GEOSITE/GEOIP 兜底规则与选择组 MATCH，
// 且完整序列 = 私有网段 4 条 → 强制代理（内置+用户）→ 直连（白名单+内置）→ cn 兜底。
// （yaml.v3 会把含 emoji 的字符串写成 \UXXXX 转义——这是合法 YAML，
// mihomo 能正常反序列化，因此断言走解析后的值而不是子串。）
func TestRuleModeRules(t *testing.T) {
	const wl = "my-lan.example.org"
	const pf = "corp.example.net"
	raw, err := Generate([]byte(sampleSubscription), Options{
		Mode:        "rule",
		Secret:      "s",
		Whitelist:   []string{wl},
		ProxyForced: []string{pf},
	})
	if err != nil {
		t.Fatal(err)
	}
	var cfg struct {
		Rules []string `yaml:"rules"`
	}
	if err := yaml.Unmarshal(raw, &cfg); err != nil {
		t.Fatal(err)
	}
	forced := mergedForcedItems([]string{pf})
	base := RulesWithMode("rule")
	want := make([]string, 0, len(base)+len(forced)+len(directRules([]string{wl}, forced)))
	want = append(want, base[:privateCIDRCount]...)
	want = append(want, itemsToRules(forced, GroupSelect)...)
	want = append(want, directRules([]string{wl}, forced)...)
	want = append(want, base[privateCIDRCount:]...)
	if len(cfg.Rules) != len(want) {
		t.Fatalf("规则数量不符: got %d want %d\n%v", len(cfg.Rules), len(want), cfg.Rules)
	}
	for i, r := range want {
		if cfg.Rules[i] != r {
			t.Fatalf("规则[%d]=%q 期望 %q", i, cfg.Rules[i], r)
		}
	}
}

// TestBuiltinListsOrdering 内置名单的关键语义：
// 强制代理（内置+用户）压在一切直连规则之上；同一域名冲突时去重不留死规则；
// 私有网段与 cn/geosite/geoip 兜底保持原位。
func TestBuiltinListsOrdering(t *testing.T) {
	raw, err := Generate([]byte(sampleSubscription), Options{
		Mode:        "rule",
		Secret:      "s",
		Whitelist:   []string{"openai.com"},   // 与内置强制代理默认名单冲突
		ProxyForced: []string{"bilibili.com"}, // 与内置国内直连名单冲突
	})
	if err != nil {
		t.Fatal(err)
	}
	var cfg struct {
		Rules []string `yaml:"rules"`
	}
	if err := yaml.Unmarshal(raw, &cfg); err != nil {
		t.Fatal(err)
	}
	rules := cfg.Rules
	idxOf := func(rule string) int {
		for i, r := range rules {
			if r == rule {
				return i
			}
		}
		return -1
	}
	if len(rules) == 0 || rules[0] != "IP-CIDR,127.0.0.0/8,DIRECT,no-resolve" {
		t.Fatalf("私有网段规则必须最前: %v", rules[:min(4, len(rules))])
	}
	// 内置强制代理生效，且压在 cn 兜底规则之前
	openai := idxOf("DOMAIN-SUFFIX,openai.com," + GroupSelect)
	if openai < 0 {
		t.Fatalf("内置强制代理规则缺失: %v", rules)
	}
	cn := idxOf("DOMAIN-SUFFIX,cn,DIRECT")
	if cn < 0 || openai > cn {
		t.Fatalf("强制代理规则应在 cn 兜底之前: openai=%d cn=%d", openai, cn)
	}
	// 用户把内置直连域名写入强制代理：直连规则被去重，只保留代理规则
	bili := idxOf("DOMAIN-SUFFIX,bilibili.com," + GroupSelect)
	if bili < 0 {
		t.Fatalf("用户补充的强制代理规则缺失")
	}
	if idxOf("DOMAIN-SUFFIX,bilibili.com,DIRECT") >= 0 {
		t.Fatal("bilibili.com 已强制代理，不应残留 DIRECT 死规则")
	}
	// 用户把内置强制代理域名写进直连白名单：白名单条目被去重，代理规则优先
	if idxOf("DOMAIN-SUFFIX,openai.com,DIRECT") >= 0 {
		t.Fatal("openai.com 已强制代理，白名单不应残留 DIRECT 死规则")
	}
	// 内置直连名单生效（baidu.com 有 DOMAIN-KEYWORD 兜底，这里挑无关键词覆盖的域名验证）
	if idxOf("DOMAIN-SUFFIX,zhihu.com,DIRECT") < 0 {
		t.Fatal("内置国内直连名单规则缺失")
	}
}

// TestDefaultListsSanity 内置名单自身必须能全部通过规范化（防止以后往里塞坏条目）。
func TestDefaultListsSanity(t *testing.T) {
	if _, err := NormalizeWhitelist(DefaultProxyDomains); err != nil {
		t.Fatalf("内置强制代理名单含非法条目: %v", err)
	}
	if _, err := NormalizeWhitelist(DefaultDirectDomains); err != nil {
		t.Fatalf("内置国内直连名单含非法条目: %v", err)
	}
	if len(DefaultProxyDomains) == 0 || len(DefaultDirectDomains) == 0 {
		t.Fatal("内置名单不应为空")
	}
}

// TestNoProxiesErrors 无节点订阅应报错。
func TestNoProxiesErrors(t *testing.T) {
	if _, err := Generate([]byte("proxies: []\n"), Options{Mode: "rule", Secret: "s"}); err == nil {
		t.Fatal("空 proxies 应返回错误")
	}
}

// TestRandomSecret 密钥长度与唯一性。
func TestRandomSecret(t *testing.T) {
	a, _ := RandomSecret()
	b, _ := RandomSecret()
	if len(a) != 48 || a == b {
		t.Fatalf("随机密钥异常: %s %s", a, b)
	}
}

// TestParseRejectedByMihomo 保底：乱配置必须被 mihomo 拒绝（证明 Parse 真在干活）。
func TestParseRejectedByMihomo(t *testing.T) {
	constant.SetHomeDir(t.TempDir())
	if _, err := executor.ParseWithBytes([]byte("mixed-port: not-a-port\n")); err == nil {
		t.Fatal("非法配置应被 ParseWithBytes 拒绝")
	}
}

// TestHealthURLIsHTTP 测速 URL 必须是 http 版（早高峰 https 握手成功率低，
// http 204 更能反映真实连通性）；组 url 与默认测速值都跟随该常量。
func TestHealthURLIsHTTP(t *testing.T) {
	if HealthURL != "http://www.gstatic.com/generate_204" {
		t.Fatalf("HealthURL 应为 http 版: %s", HealthURL)
	}
	raw, err := Generate([]byte(sampleSubscription), Options{Mode: "rule", Secret: "s"})
	if err != nil {
		t.Fatal(err)
	}
	var cfg struct {
		ProxyGroups []struct {
			Name string `yaml:"name"`
			URL  string `yaml:"url"`
		} `yaml:"proxy-groups"`
	}
	if err := yaml.Unmarshal(raw, &cfg); err != nil {
		t.Fatal(err)
	}
	for _, g := range cfg.ProxyGroups {
		if g.Name == GroupAuto && g.URL != HealthURL {
			t.Fatalf("自动组 url = %s 期望 %s", g.URL, HealthURL)
		}
	}
	if strings.Contains(string(raw), "https://www.gstatic.com") {
		t.Fatal("配置中出现 https 版测速 URL")
	}
}

// TestWhitelistToRules 各形态转换。
func TestWhitelistToRules(t *testing.T) {
	got := WhitelistToRules([]string{
		"example.com",   // 域名 → DOMAIN-SUFFIX（含子域）
		"*.Example.com", // 通配 + 大写 → 规范化后与上一条相同 → 去重
		"a.example.com", // 精确 → DOMAIN
		"10.0.0.0/8",    // IP 段 → IP-CIDR,no-resolve
		"",              // 空串忽略
		"example.com",   // 重复项忽略
		"bad/cidr",      // 非法 CIDR 跳过（不让坏规则毒化整份配置）
		"bad cidr/24",   // 同上
	})
	want := []string{
		"DOMAIN-SUFFIX,example.com,DIRECT",
		"DOMAIN,a.example.com,DIRECT",
		"IP-CIDR,10.0.0.0/8,DIRECT,no-resolve",
	}
	if len(got) != len(want) {
		t.Fatalf("WhitelistToRules = %v", got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("rule[%d] = %q 期望 %q", i, got[i], want[i])
		}
	}
	// *.example.com 与 example.com 展开为同一条规则时应去重
	dup := WhitelistToRules([]string{"example.com", "*.example.com"})
	if len(dup) != 1 {
		t.Fatalf("同域名通配应去重: %v", dup)
	}
}

// TestNormalizeWhitelist 规范化与上限。
func TestNormalizeWhitelist(t *testing.T) {
	got, err := NormalizeWhitelist([]string{"  A.com ", "", "a.com", "10.0.0.0/8"})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0] != "a.com" || got[1] != "10.0.0.0/8" {
		t.Fatalf("NormalizeWhitelist = %v", got)
	}
	if _, err := NormalizeWhitelist([]string{"not a domain"}); err == nil {
		t.Fatal("含空格的域名应报错")
	}
	if _, err := NormalizeWhitelist([]string{"999.1.1.1/99"}); err == nil {
		t.Fatal("非法 CIDR 应报错")
	}
	many := make([]string, WhitelistLimit+1)
	for i := range many {
		many[i] = fmt.Sprintf("d%d.example.com", i)
	}
	if _, err := NormalizeWhitelist(many); err == nil {
		t.Fatal("超过上限应报错")
	}
}

// TestGenerateWithWhitelist 白名单规则必须出现在私有网段 4 条之后、
// DOMAIN-SUFFIX,cn 之前，且能被 mihomo 接受。
func TestGenerateWithWhitelist(t *testing.T) {
	dir := t.TempDir()
	releaseGeo(t, dir)
	constant.SetHomeDir(dir)
	raw, err := Generate([]byte(sampleSubscription), Options{
		Mode:      "rule",
		Secret:    "s",
		Whitelist: []string{"*.example.com", "10.0.0.0/8", "a.example.com"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := executor.ParseWithBytes(raw); err != nil {
		t.Fatalf("含白名单的配置被 mihomo 拒绝: %v", err)
	}
	var cfg struct {
		Rules []string `yaml:"rules"`
	}
	if err := yaml.Unmarshal(raw, &cfg); err != nil {
		t.Fatal(err)
	}
	want := []string{
		"IP-CIDR,127.0.0.0/8,DIRECT,no-resolve",
		"IP-CIDR,10.0.0.0/8,DIRECT,no-resolve",
		"IP-CIDR,172.16.0.0/12,DIRECT,no-resolve",
		"IP-CIDR,192.168.0.0/16,DIRECT,no-resolve",
		"IP-CIDR,100.64.0.0/10,DIRECT,no-resolve",
	}
	want = append(want, itemsToRules(DefaultProxyDomains, GroupSelect)...)
	want = append(want,
		"DOMAIN-SUFFIX,example.com,DIRECT",
		"IP-CIDR,10.0.0.0/8,DIRECT,no-resolve",
		"DOMAIN,a.example.com,DIRECT",
	)
	want = append(want, directRules(nil, DefaultProxyDomains)...)
	want = append(want, "DOMAIN-SUFFIX,cn,DIRECT")
	if len(cfg.Rules) < len(want) {
		t.Fatalf("规则太少: %v", cfg.Rules)
	}
	for i, w := range want {
		if cfg.Rules[i] != w {
			t.Fatalf("规则[%d] = %q 期望 %q（白名单必须在私有网段之后、cn 之前）", i, cfg.Rules[i], w)
		}
	}
}

const customNodeHysteria2 = "hysteria2://letmein@example.com:8443?sni=example.com&insecure=1#我的HY2"

// TestGenerateWithCustomProxies 自定义节点追加到 proxies 末尾并并入两个策略组；
// 与订阅节点重名时自动加后缀而不是让 mihomo 拒绝整份配置。
func TestGenerateWithCustomProxies(t *testing.T) {
	dir := t.TempDir()
	releaseGeo(t, dir)
	constant.SetHomeDir(dir)
	ps, ok, failed := nodelink.Parse(customNodeHysteria2)
	if ok != 1 || failed != 0 {
		t.Fatalf("样例链接解析失败: ok=%d failed=%d", ok, failed)
	}
	custom := []map[string]any{ps[0]}
	// 与订阅节点重名的第二个自定义节点
	custom = append(custom, map[string]any{"type": "ss", "name": "🇭🇰 香港 IEPL 01",
		"server": "dup.example.com", "port": 8388, "cipher": "aes-128-gcm", "password": "p"})

	raw, err := Generate([]byte(sampleSubscription), Options{
		Mode: "rule", Secret: "s", CustomProxies: custom,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := executor.ParseWithBytes(raw); err != nil {
		t.Fatalf("含自定义节点的配置被 mihomo 拒绝: %v\n%s", err, raw)
	}
	var cfg struct {
		Proxies     []map[string]any `yaml:"proxies"`
		ProxyGroups []struct {
			Name    string   `yaml:"name"`
			Proxies []string `yaml:"proxies"`
		} `yaml:"proxy-groups"`
	}
	if err := yaml.Unmarshal(raw, &cfg); err != nil {
		t.Fatal(err)
	}
	if len(cfg.Proxies) != 4 { // 订阅 2 + 自定义 2（重名节点改后缀保留）
		t.Fatalf("proxies 数量不符: %d", len(cfg.Proxies))
	}
	if _, ok := cfg.Proxies[2]["password"]; !ok || cfg.Proxies[2]["type"] != "hysteria2" {
		t.Fatalf("自定义 hysteria2 节点未追加到末尾: %v", cfg.Proxies[2])
	}
	var inSelect, inAuto, dupFound bool
	var autoNames []string
	for _, g := range cfg.ProxyGroups {
		for _, n := range g.Proxies {
			if n == "我的HY2" {
				switch g.Name {
				case GroupSelect:
					inSelect = true
				case GroupAuto:
					inAuto = true
				}
			}
			if strings.HasPrefix(n, "🇭🇰 香港 IEPL 01-") {
				dupFound = true
			}
		}
		if g.Name == GroupAuto {
			autoNames = g.Proxies
		}
	}
	if !inSelect || !inAuto {
		t.Fatalf("自定义节点未并入策略组: select=%v auto=%v", inSelect, inAuto)
	}
	if !dupFound {
		t.Fatalf("重名自定义节点未保留（应加后缀）: %v", autoNames)
	}
}

// 确保压缩后的 geodata 资源文件存在且可正常解压（生产路径由 main.go go:embed 提供）。
func TestGeoDataResourcesExist(t *testing.T) {
	root := "../../assets/geodata"
	for _, f := range []string{"GEOIP.metadb.xz", "GEOSITE.dat.xz"} {
		data, err := os.ReadFile(filepath.Join(root, f))
		if err != nil {
			t.Fatalf("assets/geodata/%s 缺失: %v", f, err)
		}
		xr, err := xz.NewReader(bytes.NewReader(data))
		if err != nil {
			t.Fatalf("assets/geodata/%s 不是合法 xz: %v", f, err)
		}
		raw, err := io.ReadAll(xr)
		if err != nil || len(raw) == 0 {
			t.Fatalf("assets/geodata/%s 解压失败或为空: len=%d err=%v", f, len(raw), err)
		}
	}
}

// TestGenerateTunEnabled Options.Tun=true 时 tun.enable 必须为 true 且其余
// TUN 模板字段（mixed 栈 / dns-hijack / auto-route）不变，并能被 mihomo 接受。
func TestGenerateTunEnabled(t *testing.T) {
	dir := t.TempDir()
	releaseGeo(t, dir)
	constant.SetHomeDir(dir)
	raw, err := Generate([]byte(sampleSubscription), Options{
		Mode: "rule", Secret: "s", MixedPort: 17895, ExternalController: "127.0.0.1:19099",
		Tun: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := executor.ParseWithBytes(raw); err != nil {
		t.Fatalf("TUN 配置被 mihomo 拒绝: %v", err)
	}
	var cfg struct {
		TUN struct {
			Enable              bool     `yaml:"enable"`
			Stack               string   `yaml:"stack"`
			DNSHijack           []string `yaml:"dns-hijack"`
			AutoRoute           bool     `yaml:"auto-route"`
			AutoDetectInterface bool     `yaml:"auto-detect-interface"`
		} `yaml:"tun"`
	}
	if err := yaml.Unmarshal(raw, &cfg); err != nil {
		t.Fatal(err)
	}
	if !cfg.TUN.Enable || cfg.TUN.Stack != "system" || !cfg.TUN.AutoRoute ||
		!cfg.TUN.AutoDetectInterface || len(cfg.TUN.DNSHijack) == 0 || cfg.TUN.DNSHijack[0] != "any:53" {
		t.Fatalf("TUN 模板字段不符: %+v", cfg.TUN)
	}
	// 默认关闭
	raw2, err := Generate([]byte(sampleSubscription), Options{Mode: "rule", Secret: "s"})
	if err != nil {
		t.Fatal(err)
	}
	var cfg2 struct {
		TUN struct {
			Enable bool `yaml:"enable"`
		} `yaml:"tun"`
	}
	if err := yaml.Unmarshal(raw2, &cfg2); err != nil {
		t.Fatal(err)
	}
	if cfg2.TUN.Enable {
		t.Fatal("默认 tun.enable 应为 false")
	}
}

// TestNormalizeRouteGroups 分流规则校验：组名/域名/节点必填、上限、去重规范化。
func TestNormalizeRouteGroups(t *testing.T) {
	got, err := NormalizeRouteGroups([]RouteGroup{{
		Name:    " AI 专线 ",
		Domains: []string{"*.ChatGPT.com", "chatgpt.com", " claude.ai ", ""},
		Nodes:   []string{"🇺🇸 US-01", "🇺🇸 US-01", ""},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].Name != "AI 专线" ||
		len(got[0].Domains) != 3 || got[0].Domains[0] != "*.chatgpt.com" ||
		len(got[0].Nodes) != 1 || got[0].Nodes[0] != "🇺🇸 US-01" {
		t.Fatalf("NormalizeRouteGroups = %+v", got)
	}

	// 各种非法输入
	for i, bad := range []RouteGroup{
		{Name: "", Domains: []string{"a.com"}, Nodes: []string{"n"}},                  // 空组名
		{Name: "a,b", Domains: []string{"a.com"}, Nodes: []string{"n"}},               // 组名含逗号
		{Name: "x", Domains: nil, Nodes: []string{"n"}},                               // 无域名
		{Name: "x", Domains: []string{"a.com"}, Nodes: nil},                           // 无节点
		{Name: "x", Domains: []string{"a.com", "not a domain"}, Nodes: []string{"n"}}, // 非法域名
		{Name: "x", Domains: []string{"a.com"}, Nodes: []string{"n"}, Auto: true},     // 合法（Auto 透传）
	} {
		_, err := NormalizeRouteGroups([]RouteGroup{bad})
		shouldErr := i != 5
		if shouldErr && err == nil {
			t.Fatalf("用例 %d 应报错: %+v", i, bad)
		}
		if !shouldErr && err != nil {
			t.Fatalf("用例 %d 不应报错: %v", i, err)
		}
	}

	// 组名重复 / 超组数上限
	if _, err := NormalizeRouteGroups([]RouteGroup{
		{Name: "x", Domains: []string{"a.com"}, Nodes: []string{"n"}},
		{Name: "x", Domains: []string{"b.com"}, Nodes: []string{"n"}},
	}); err == nil {
		t.Fatal("组名重复应报错")
	}
	many := make([]RouteGroup, MaxRouteGroups+1)
	for i := range many {
		many[i] = RouteGroup{Name: fmt.Sprintf("g%d", i), Domains: []string{"a.com"}, Nodes: []string{"n"}}
	}
	if _, err := NormalizeRouteGroups(many); err == nil {
		t.Fatal("超过组数上限应报错")
	}
}

// TestGenerateWithRouteGroups 分流规则生成：组内只含存在的节点、
// 规则插在私有网段之后 / 白名单之前、能被 mihomo 接受；失效组整组跳过。
func TestGenerateWithRouteGroups(t *testing.T) {
	dir := t.TempDir()
	releaseGeo(t, dir)
	constant.SetHomeDir(dir)
	raw, err := Generate([]byte(sampleSubscription), Options{
		Mode:      "rule",
		Secret:    "s",
		Whitelist: []string{"*.cn.com"},
		RouteGroups: []RouteGroup{
			{
				Name:    "AI 专线",
				Domains: []string{"*.chatgpt.com", "claude.ai", "10.0.0.0/8"},
				Nodes:   []string{"🇺🇸 不存在的节点", "🇯🇵 日本 [B]:02"},
			},
			{
				Name:    "空组",
				Domains: []string{"gone.example.com"},
				Nodes:   []string{"🇺🇸 不存在的节点"},
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := executor.ParseWithBytes(raw); err != nil {
		t.Fatalf("含分流规则的配置被 mihomo 拒绝: %v\n%s", err, raw)
	}
	var cfg struct {
		ProxyGroups []struct {
			Name    string   `yaml:"name"`
			Type    string   `yaml:"type"`
			Proxies []string `yaml:"proxies"`
		} `yaml:"proxy-groups"`
		Rules []string `yaml:"rules"`
	}
	if err := yaml.Unmarshal(raw, &cfg); err != nil {
		t.Fatal(err)
	}
	// 组：固定 3 个（含 GLOBAL）+ 1 个分流组（空组整组跳过）
	if len(cfg.ProxyGroups) != 4 || cfg.ProxyGroups[2].Name != "GLOBAL" || cfg.ProxyGroups[3].Name != "AI 专线" || cfg.ProxyGroups[3].Type != "select" {
		t.Fatalf("策略组不符: %+v", cfg.ProxyGroups)
	}
	if len(cfg.ProxyGroups[3].Proxies) != 1 || cfg.ProxyGroups[3].Proxies[0] != "🇯🇵 日本 [B]:02" {
		t.Fatalf("分流组节点过滤失败: %v", cfg.ProxyGroups[3].Proxies)
	}
	// 规则顺序：私有/CGNAT 网段 5 条 → 分流规则 → 强制代理（内置）→ 白名单 → 国内分流
	want := []string{
		"IP-CIDR,127.0.0.0/8,DIRECT,no-resolve",
		"IP-CIDR,10.0.0.0/8,DIRECT,no-resolve",
		"IP-CIDR,172.16.0.0/12,DIRECT,no-resolve",
		"IP-CIDR,192.168.0.0/16,DIRECT,no-resolve",
		"IP-CIDR,100.64.0.0/10,DIRECT,no-resolve",
		"DOMAIN-SUFFIX,chatgpt.com,AI 专线",
		"DOMAIN-SUFFIX,claude.ai,AI 专线",
		"IP-CIDR,10.0.0.0/8,AI 专线,no-resolve",
	}
	want = append(want, itemsToRules(DefaultProxyDomains, GroupSelect)...)
	want = append(want, "DOMAIN-SUFFIX,cn.com,DIRECT")
	want = append(want, directRules(nil, DefaultProxyDomains)...)
	want = append(want, "DOMAIN-SUFFIX,cn,DIRECT")
	if len(cfg.Rules) < len(want) {
		t.Fatalf("规则太少: %v", cfg.Rules)
	}
	for i, w := range want {
		if cfg.Rules[i] != w {
			t.Fatalf("规则[%d] = %q 期望 %q", i, cfg.Rules[i], w)
		}
	}
}

// TestGenerateRouteGroupsAutoType Auto=true 生成 url-test 组（自动选组内最快）。
func TestGenerateRouteGroupsAutoType(t *testing.T) {
	dir := t.TempDir()
	releaseGeo(t, dir)
	constant.SetHomeDir(dir)
	raw, err := Generate([]byte(sampleSubscription), Options{
		Mode:   "rule",
		Secret: "s",
		RouteGroups: []RouteGroup{{
			Name:    "AI 专线",
			Domains: []string{"*.chatgpt.com"},
			Nodes:   []string{"🇭🇰 香港 IEPL 01"},
			Auto:    true,
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := executor.ParseWithBytes(raw); err != nil {
		t.Fatalf("配置被 mihomo 拒绝: %v", err)
	}
	var cfg struct {
		ProxyGroups []struct {
			Name     string   `yaml:"name"`
			Type     string   `yaml:"type"`
			URL      string   `yaml:"url"`
			Interval int      `yaml:"interval"`
			Timeout  int      `yaml:"timeout"`
			Lazy     *bool    `yaml:"lazy"`
			Proxies  []string `yaml:"proxies"`
		} `yaml:"proxy-groups"`
	}
	if err := yaml.Unmarshal(raw, &cfg); err != nil {
		t.Fatal(err)
	}
	var found bool
	for _, g := range cfg.ProxyGroups {
		if g.Name == "AI 专线" {
			found = true
			if g.Type != "url-test" || g.URL != HealthURL || g.Interval != 300 || g.Timeout != 5000 || g.Lazy == nil || !*g.Lazy || len(g.Proxies) != 1 {
				t.Fatalf("Auto 组模板不符: %+v", g)
			}
		}
	}
	if !found {
		t.Fatal("缺少分流组")
	}
}

// TestGenerateRouteGroupNameCollision 组名与固定组冲突时自动加后缀，规则跟随改名。
func TestGenerateRouteGroupNameCollision(t *testing.T) {
	dir := t.TempDir()
	releaseGeo(t, dir)
	constant.SetHomeDir(dir)
	raw, err := Generate([]byte(sampleSubscription), Options{
		Mode:   "rule",
		Secret: "s",
		RouteGroups: []RouteGroup{
			{Name: GroupAuto, Domains: []string{"*.chatgpt.com"}, Nodes: []string{"🇭🇰 香港 IEPL 01"}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := executor.ParseWithBytes(raw); err != nil {
		t.Fatalf("配置被 mihomo 拒绝: %v", err)
	}
	var cfg struct {
		ProxyGroups []struct {
			Name   string `yaml:"name"`
			Origin string `yaml:"-"` // 占位
		} `yaml:"proxy-groups"`
		Rules []string `yaml:"rules"`
	}
	if err := yaml.Unmarshal(raw, &cfg); err != nil {
		t.Fatal(err)
	}
	count := 0
	for _, g := range cfg.ProxyGroups {
		if strings.HasPrefix(g.Name, GroupAuto) {
			count++
		}
	}
	if count != 2 {
		t.Fatalf("组名冲突未加后缀: %+v", cfg.ProxyGroups)
	}
	suffix := ""
	for _, g := range cfg.ProxyGroups {
		if g.Name != GroupAuto && strings.HasPrefix(g.Name, GroupAuto) {
			suffix = g.Name
		}
	}
	want := "DOMAIN-SUFFIX,chatgpt.com," + suffix
	found := false
	for _, r := range cfg.Rules {
		if r == want {
			found = true
		}
	}
	if !found {
		t.Fatalf("分流规则未跟随改名后的组名 %q: %v", suffix, cfg.Rules)
	}
}
