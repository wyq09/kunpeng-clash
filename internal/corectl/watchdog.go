package corectl

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"time"

	"github.com/metacubex/mihomo/component/resolver"
	"github.com/metacubex/mihomo/hub/executor"
	"github.com/metacubex/mihomo/hub/route"

	"kunpeng/internal/configgen"
)

// 组名与健康检查 URL 来自 configgen（单一事实来源）。
const (
	GroupSelect = configgen.GroupSelect
	GroupAuto   = configgen.GroupAuto
	HealthURL   = configgen.HealthURL
)

func bodyReader(b []byte) io.Reader {
	if b == nil {
		return nil
	}
	return bytes.NewReader(b)
}

// 看门狗参数（DESIGN.md §7）。var 而非 const 仅为测试可注入短周期。
var (
	watchdogInterval   = 5 * time.Second  // /version 轮询周期
	watchdogFailLimit  = 3                // 连续失败次数判定崩溃（防重载瞬时抖动误杀）
	healthInterval     = 30 * time.Second // 出口健康检查周期
	healthFailLimit    = 2                // 连续失败次数触发自动切换/重选
	healthProbeTimeout = 5000             // 延迟测试超时 ms
)

// BackoffDelays 返回看门狗重启退避序列（供单元测试断言）。
func (c *Controller) BackoffDelays() []time.Duration { return c.backoff }

// NextBackoff 返回第 n 次重试前的等待时长；超过序列长度返回 0 表示放弃。
func NextBackoff(delays []time.Duration, attempt int) time.Duration {
	if attempt < 0 || attempt >= len(delays) {
		return 0
	}
	return delays[attempt]
}

// watchdog 监测内核健康：/version 每 5s 探测，连续失败判崩溃 →
// 清系统代理（OnCrash 回调）→ 指数退避重启（最多 5 次）→ 成功后 OnRecovered。
func (c *Controller) watchdog(ctx context.Context) {
	failCount := 0
	tick := time.NewTicker(watchdogInterval)
	defer tick.Stop()
	for ctx.Err() == nil {
		<-tick.C
		probeErr := c.versionOK()
		if probeErr == nil {
			failCount = 0
			continue
		}
		failCount++
		if failCount < watchdogFailLimit {
			continue
		}
		// 判定崩溃：只停事件流与健康检查，看门狗自身必须存活执行退避重启。
		c.mu.Lock()
		if c.stopped || !c.running {
			c.mu.Unlock()
			return
		}
		c.stopStreamSessionLocked()
		executor.Shutdown()
		route.ReCreateServer(&route.Config{}) // 空地址 = 关闭现有 API 服务
		c.running = false
		c.restartAttempts = 0
		c.mu.Unlock()

		msg := fmt.Sprintf("内核失去响应（%s），正在自动恢复…", probeErr)
		c.mu.Lock()
		c.message = msg
		c.mu.Unlock()
		log.Printf("[kunpeng][watchdog] %s", msg)
		if c.opt.OnCrash != nil {
			c.opt.OnCrash(msg)
		}
		c.restartLoop(ctx)
		return
	}
}

// restartLoop 按指数退避重启，成功则恢复事件会话并回调 OnRecovered。
func (c *Controller) restartLoop(ctx context.Context) {
	for attempt := 0; ; attempt++ {
		delay := NextBackoff(c.backoff, attempt)
		if delay == 0 {
			c.mu.Lock()
			c.running = false
			c.message = "内核连续 5 次自动重启失败，已停止；请手动重启"
			c.mu.Unlock()
			if c.opt.OnCrash != nil {
				c.opt.OnCrash("内核连续自动重启失败，请手动重启")
			}
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
		log.Printf("[kunpeng][watchdog] 第 %d 次自动重启（退避 %s）", attempt+1, delay)
		if !c.restartAttempt() {
			c.mu.Lock()
			stopped := c.stopped
			c.mu.Unlock()
			if stopped {
				return // 用户在此期间手动停止
			}
			continue
		}
		// 重启成功（restartAttempt→applyLocked 已重建事件会话），记录计数并回调。
		c.mu.Lock()
		c.restartAttempts = attempt + 1
		c.mu.Unlock()
		log.Printf("[kunpeng][watchdog] 内核已在第 %d 次尝试后恢复", attempt+1)
		if c.opt.OnRecovered != nil {
			c.opt.OnRecovered()
		}
		return
	}
}

// healthCheck 每 30s 对当前实际出口节点（及自定义 url-test 分流组）做延迟测试：
//   - direct 模式下跳过探活并重置计数；
//   - 手动选了某节点且连续 2 次失败：把 🚀 节点选择 切到 ♻️ 自动选择并触发全组重测；
//   - 已在 ♻️ 自动选择且其当前节点连续 2 次失败：立即触发 ♻️ 自动选择 全组重测，
//     若全部节点均不可用则提示用户检查网络或更新/切换订阅；
//   - 切换离开失效节点后，清理挂在该失效节点上的僵尸连接并重置 DNS 缓存。
func (c *Controller) healthCheck(ctx context.Context) {
	failCount := 0
	allFailedNotified := false
	routeGroupFails := map[string]int{}
	tick := time.NewTicker(healthInterval)
	defer tick.Stop()
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		if c.currentMode() == "direct" {
			failCount = 0
			allFailedNotified = false
			continue
		}
		now, err := c.groupNow(GroupSelect)
		if err != nil {
			continue // 内核不可用交给看门狗
		}
		if now == "" || now == "DIRECT" {
			failCount = 0
			allFailedNotified = false
		} else {
			target := now
			inAuto := now == GroupAuto
			if inAuto {
				exit, err := c.groupNow(GroupAuto)
				if err == nil && exit != "" {
					target = exit
				} else {
					target = ""
				}
			}
			if target != "" {
				if _, err := c.ProxyDelay(target, HealthURL, healthProbeTimeout); err != nil {
					failCount++
					if failCount >= healthFailLimit {
						failCount = 0
						if inAuto {
							log.Printf("[kunpeng][health] 自动组当前节点 %s 连续不可用，立即触发重新测速选优", target)
							if _, gerr := c.GroupDelay(GroupAuto, HealthURL, healthProbeTimeout); gerr == nil {
								allFailedNotified = false
								if after, aerr := c.groupNow(GroupAuto); aerr == nil && after != "" && after != target {
									c.CloseProxyConnections(target)
									resolver.ResetConnection()
									c.setMessage("当前出口连续不可用，已自动切换到 " + after)
								}
							} else if !allFailedNotified {
								allFailedNotified = true
								c.setMessage("当前订阅全部节点无法连通，请检查网络或更新/切换订阅")
							}
						} else {
							if serr := c.Select(GroupSelect, GroupAuto); serr == nil {
								_, gerr := c.GroupDelay(GroupAuto, HealthURL, healthProbeTimeout)
								c.CloseProxyConnections(target)
								resolver.ResetConnection()
								if gerr == nil {
									allFailedNotified = false
									c.setMessage("当前出口连续不可用，已自动切换到 " + GroupAuto)
								} else if !allFailedNotified {
									allFailedNotified = true
									c.setMessage("当前订阅全部节点无法连通，请检查网络或更新/切换订阅")
								}
							}
						}
					}
				} else {
					failCount = 0
					allFailedNotified = false
				}
			}
		}

		// 检查自定义自动测速分流组（URLTest 且非 GroupAuto）
		c.checkRouteURLTestGroups(routeGroupFails)
	}
}

// checkRouteURLTestGroups 对除 GroupAuto 外的 URLTest 分流组执行与主出口一致的故障转移。
func (c *Controller) checkRouteURLTestGroups(fails map[string]int) {
	all, err := c.All()
	if err != nil {
		return
	}
	rawProxies, _ := all["proxies"].(map[string]any)
	if len(rawProxies) == 0 {
		return
	}
	active := map[string]bool{}
	for name, val := range rawProxies {
		if name == GroupAuto {
			continue
		}
		m, _ := val.(map[string]any)
		if m == nil {
			continue
		}
		typ, _ := m["type"].(string)
		if typ != "URLTest" {
			continue
		}
		now, _ := m["now"].(string)
		if now == "" || now == "DIRECT" {
			continue
		}
		active[name] = true
		if _, err := c.ProxyDelay(now, HealthURL, healthProbeTimeout); err != nil {
			fails[name]++
			if fails[name] >= healthFailLimit {
				fails[name] = 0
				log.Printf("[kunpeng][health] 分流组 %s 当前节点 %s 连续不可用，触发重测", name, now)
				if _, gerr := c.GroupDelay(name, HealthURL, healthProbeTimeout); gerr == nil {
					if after, aerr := c.groupNow(name); aerr == nil && after != "" && after != now {
						c.CloseProxyConnections(now)
						resolver.ResetConnection()
						c.setMessage(fmt.Sprintf("分流组 %s 当前节点不可用，已切换到 %s", name, after))
					}
				}
			}
		} else {
			fails[name] = 0
		}
	}
	for name := range fails {
		if !active[name] {
			delete(fails, name)
		}
	}
}

// currentMode 查询内核当前运行模式（rule/global/direct），查询失败返回空串。
func (c *Controller) currentMode() string {
	var out struct {
		Mode string `json:"mode"`
	}
	if err := c.apiJSON("GET", "/configs", nil, &out); err != nil {
		return ""
	}
	return out.Mode
}

// CloseProxyConnections 关闭所有链路中包含 proxyName 的活跃代理连接（跳过 DIRECT），
// 防止节点故障切换后旧的长连接（浏览器 HTTP/2、WebSocket）继续卡死在失效节点上。
func (c *Controller) CloseProxyConnections(proxyName string) {
	if proxyName == "" || proxyName == "DIRECT" {
		return
	}
	var snap struct {
		Connections []struct {
			ID     string   `json:"id"`
			Chains []string `json:"chains"`
		} `json:"connections"`
	}
	if err := c.apiJSON("GET", "/connections", nil, &snap); err != nil {
		return
	}
	for _, conn := range snap.Connections {
		if conn.ID == "" {
			continue
		}
		hasDirect := false
		hasTarget := false
		for _, ch := range conn.Chains {
			if ch == "DIRECT" {
				hasDirect = true
				break
			}
			if ch == proxyName {
				hasTarget = true
			}
		}
		if !hasDirect && hasTarget {
			_ = c.DeleteConnection(conn.ID)
		}
	}
}

// ---------------------------------------------------------------------------
// REST 桥接（app.ProxyService 与健康检查共用）
// ---------------------------------------------------------------------------

// apiJSON 发起 external-controller REST 请求并解码 JSON。
func (c *Controller) apiJSON(method, path string, body []byte, out any) error {
	return c.apiJSONWithClient(c.client, method, path, body, out)
}

func (c *Controller) apiJSONWithClient(httpClient *http.Client, method, path string, body []byte, out any) error {
	req, err := http.NewRequestWithContext(context.Background(), method, c.streamURL(path), bodyReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.opt.Secret)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		buf := make([]byte, 2048)
		n, _ := resp.Body.Read(buf)
		return fmt.Errorf("HTTP %d: %s", resp.StatusCode, string(buf[:n]))
	}
	if out == nil {
		return nil
	}
	return json.NewDecoder(resp.Body).Decode(out)
}

// groupNow 查询组当前选中的节点（GET /proxies/{group} → now）。
func (c *Controller) groupNow(group string) (string, error) {
	var out struct {
		Now string `json:"now"`
	}
	if err := c.apiJSON("GET", "/proxies/"+url.PathEscape(group), nil, &out); err != nil {
		return "", err
	}
	return out.Now, nil
}

// All GET /proxies 全量。
func (c *Controller) All() (map[string]any, error) {
	var out map[string]any
	if err := c.apiJSON("GET", "/proxies", nil, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// Select PUT /proxies/{group} 选择节点。
func (c *Controller) Select(group, name string) error {
	body, _ := json.Marshal(map[string]string{"name": name})
	return c.apiJSON("PUT", "/proxies/"+url.PathEscape(group), body, nil)
}

// GroupDelay GET /proxies/{group}/delay 批量延迟测试。
func (c *Controller) GroupDelay(group, probeURL string, timeoutMs int) (map[string]any, error) {
	if timeoutMs <= 0 {
		timeoutMs = healthProbeTimeout
	}
	path := fmt.Sprintf("/proxies/%s/delay?url=%s&timeout=%d",
		url.PathEscape(group), url.QueryEscape(probeURL), timeoutMs)
	var out map[string]any
	if err := c.apiJSONWithClient(c.delayClient, "GET", path, nil, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// Delay 单节点延迟结果。
type Delay struct {
	Name    string
	Delay   int
	Message string
}

// ProxyDelay GET /proxies/{name}/delay。
func (c *Controller) ProxyDelay(name, probeURL string, timeoutMs int) (Delay, error) {
	if timeoutMs <= 0 {
		timeoutMs = healthProbeTimeout
	}
	path := fmt.Sprintf("/proxies/%s/delay?url=%s&timeout=%d",
		url.PathEscape(name), url.QueryEscape(probeURL), timeoutMs)
	var out struct {
		Delay   int    `json:"delay"`
		Message string `json:"message"`
	}
	if err := c.apiJSON("GET", path, nil, &out); err != nil {
		return Delay{Name: name, Message: err.Error()}, err
	}
	return Delay{Name: name, Delay: out.Delay, Message: out.Message}, nil
}

// Rules GET /rules。
func (c *Controller) Rules() (map[string]any, error) {
	var out map[string]any
	if err := c.apiJSON("GET", "/rules", nil, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// DeleteConnection DELETE /connections/{id} 关闭单个连接。
func (c *Controller) DeleteConnection(id string) error {
	return c.apiJSON("DELETE", "/connections/"+url.PathEscape(id), nil, nil)
}

// CloseAllConnections DELETE /connections 关闭全部连接。
func (c *Controller) CloseAllConnections() error {
	return c.apiJSON("DELETE", "/connections", nil, nil)
}
