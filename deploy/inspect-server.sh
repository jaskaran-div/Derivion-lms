#!/usr/bin/env bash
# READ-ONLY inspection of the LMS EC2 host, for sizing nginx and PM2 cluster mode.
# It changes nothing: no restarts, no writes, no package installs. `sudo` is used only to read the nginx
# config (nginx -T) and to count journal errors. Secrets are never printed: .env values are shown only as
# "set"/"unset" (except a few harmless ones listed below), and the database URL only as host + query options.
#
# Run from your machine (where SSH works), from the repository root. See docs/SERVER-INSPECTION.md for
# PowerShell, Git Bash and WSL. Git Bash / WSL / Linux / macOS:
#   ssh -i /path/to/isft-lms-key.pem ubuntu@3.25.147.4 "tr -d '\r' | bash -s" < deploy/inspect-server.sh > server-inspection.txt
# then share server-inspection.txt. ("tr -d '\r'" strips Windows line endings, should the file have any.)
set -u
APP_DIR="${APP_DIR:-$HOME/apps/Derivion-lms}"
section() { printf '\n===== %s =====\n' "$1"; }

section "HOST"
hostname; uptime
. /etc/os-release 2>/dev/null && echo "OS: $PRETTY_NAME"
echo "kernel: $(uname -r)"
TOKEN=$(curl -s -m 2 -X PUT -H "X-aws-ec2-metadata-token-ttl-seconds: 60" http://169.254.169.254/latest/api/token)
md() { curl -s -m 2 -H "X-aws-ec2-metadata-token: $TOKEN" "http://169.254.169.254/latest/meta-data/$1"; }
echo "instance-type: $(md instance-type)  az: $(md placement/availability-zone)"

section "CPU / MEMORY / DISK"
echo "vCPUs: $(nproc)"; lscpu | grep -E 'Model name|Thread|Core|Socket' | sed 's/  */ /g'
free -m; swapon --show
df -h / /tmp 2>/dev/null
echo "--- load sample (vmstat 1 5)"; vmstat 1 5
echo "--- CPU credit hint (t2/t3/t4g burstable instances throttle when credits run out; check CloudWatch CPUCreditBalance)"

section "TOP PROCESSES BY MEMORY"
ps -eo pid,user,comm,%cpu,%mem,rss,etime --sort=-rss | head -15

section "RUNTIME VERSIONS"
echo "node $(node -v 2>&1) | npm $(npm -v 2>&1) | pm2 $(pm2 -v 2>/dev/null || echo 'not installed')"
nginx -v 2>&1
redis-server --version 2>/dev/null || echo "redis-server: not on PATH"

section "SYSTEMD SERVICES (LMS)"
for s in derivion-lms-backend derivion-lms-frontend derivion-lms-worker nginx redis-server redis; do
  if systemctl list-unit-files "$s.service" --no-legend 2>/dev/null | grep -q .; then
    printf '%-24s active=%-9s enabled=%-9s mem=%s restarts=%s since=%s\n' "$s" \
      "$(systemctl is-active "$s")" "$(systemctl is-enabled "$s" 2>/dev/null)" \
      "$(systemctl show "$s" -p MemoryCurrent --value)" "$(systemctl show "$s" -p NRestarts --value)" \
      "$(systemctl show "$s" -p ActiveEnterTimestamp --value)"
  fi
done
for s in derivion-lms-backend derivion-lms-frontend derivion-lms-worker; do
  echo "--- unit: $s (Environment= lines hidden)"
  systemctl cat "$s" 2>/dev/null | grep -vE '^\s*#|^\s*$' | sed -E 's/^(Environment=[^=]+=).*/\1<hidden>/' \
    | sed -E 's/((password|secret|token|key)=)[^ ]+/\1<hidden>/Ig'
done

section "PM2 PROCESSES (names, mode, memory only; environments are never printed)"
if command -v pm2 >/dev/null; then
  pm2 jlist 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try {
        for (const p of JSON.parse(s)) {
          const e = p.pm2_env || {};
          console.log([p.name, "status=" + e.status, "mode=" + e.exec_mode, "instances=" + (e.instances ?? 1),
            "mem=" + Math.round((p.monit?.memory || 0) / 1048576) + "MB", "cpu=" + (p.monit?.cpu ?? 0) + "%",
            "restarts=" + e.restart_time, "max_memory_restart=" + (e.max_memory_restart || "-"), "cwd=" + e.pm_cwd].join("  "));
        }
      } catch { console.log("pm2 list not readable"); }
    });'
else echo "pm2 not installed"; fi

section "REDIS"
redis-cli ping 2>&1
redis-cli info memory 2>/dev/null | grep -E '^(used_memory_human|used_memory_peak_human|maxmemory_human|maxmemory_policy):'
redis-cli info persistence 2>/dev/null | grep -E '^(rdb_last_save_time|aof_enabled):'
redis-cli info keyspace 2>/dev/null | tail -n +2

section "NGINX CONFIG (comments and blank lines removed)"
sudo nginx -T 2>/dev/null | grep -vE '^\s*#|^\s*$' \
  | sed -E 's/((password|passwd|secret|token|api[_-]?key)[^ ;]*)\s+[^;]+;/\1 <hidden>;/I' \
  | sed -E 's/(proxy_set_header|add_header|more_set_headers)(\s+"?(authorization|x-api-key|cookie)"?)\s+[^;]+;/\1\2 <hidden>;/I'
echo "--- nginx worker processes running: $(pgrep -c -f 'nginx: worker')"

section "KERNEL / NETWORK LIMITS"
echo "ulimit -n (this shell): $(ulimit -n)"
sysctl net.core.somaxconn net.ipv4.tcp_max_syn_backlog net.ipv4.ip_local_port_range 2>/dev/null
ss -s | head -8
echo "--- listening ports"; ss -ltnp 2>/dev/null | awk 'NR==1 || /:(80|443|3000|3001|5000|5001|6379|5432)[^0-9]/' | sed -E 's/users:.*//'

section "LMS APP"
if [ -d "$APP_DIR" ]; then
  cd "$APP_DIR"
  echo "commit: $(git log -1 --format='%h %ci %s' 2>/dev/null)"; git status --short | head -10
  if [ -f backend/.env ]; then
    cd backend
    node -e '
      require("dotenv").config({ quiet: true });
      const show = ["NODE_ENV", "PORT", "AWS_REGION", "QUEUE_DRIVER", "WORKER_INTERVAL_MS", "CLIENT_URL"];
      const presence = ["REDIS_URL", "SENTRY_DSN", "CLOUDFRONT_DOMAIN", "CLOUDFRONT_KEY_PAIR_ID", "CLOUDFRONT_PRIVATE_KEY_PATH", "OPERATIONS_API_URL"];
      for (const k of show) console.log(k + "=" + (process.env[k] ?? "<unset>"));
      for (const k of presence) console.log(k + " " + (process.env[k] && !/^your/.test(process.env[k]) ? "set" : "unset"));
      try { const u = new URL(process.env.DATABASE_URL); console.log("DATABASE host=" + u.hostname + " port=" + u.port + " options=" + u.search); } catch { console.log("DATABASE_URL unreadable"); }
    ' 2>/dev/null || echo "(node/dotenv not available in backend/)"
    cd ..
  fi
  echo "--- frontend build: $(ls -d frontend/.next 2>/dev/null && stat -c '%y' frontend/.next/BUILD_ID 2>/dev/null)"
else
  echo "APP_DIR not found: $APP_DIR"
fi

section "LOG SIZES AND RECENT ERROR COUNTS (counts only; log lines can contain personal data)"
sudo du -sh /var/log/nginx /var/log/journal "$HOME/.pm2/logs" 2>/dev/null
for s in derivion-lms-backend derivion-lms-frontend derivion-lms-worker; do
  echo "$s errors in last 24h: $(sudo journalctl -u "$s" --since '24 hours ago' -p err --no-pager -q 2>/dev/null | wc -l)"
done
echo "nginx 5xx in current access log: $(sudo awk '$9 ~ /^5/' /var/log/nginx/access.log 2>/dev/null | wc -l)"

section "DONE (nothing was changed)"
