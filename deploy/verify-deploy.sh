#!/usr/bin/env bash
set -euo pipefail
SITE=https://entroaxiom.com
API=http://127.0.0.1:8000
RESPONSE=$(mktemp)
trap 'rm -f -- "$RESPONSE"' EXIT

check_200() {
  local name=$1 url=$2 code
  code=$(curl --silent --show-error --max-time 20 --output "$RESPONSE" --write-out '%{http_code}' "$url")
  echo "$name=$code"
  [[ $code == 200 ]] || { echo "$url 自检失败。" >&2; return 1; }
}

check_public_api() {
  local origin=$1 endpoint
  for endpoint in content-version home content-index 'favorites/counts?type=note&ids=deploy-probe' guestbook 'essays?limit=1'; do
    check_200 "$endpoint" "$origin/api/public/$endpoint"
    /usr/bin/node -e '
      const endpoint = process.argv[1];
      function fail(reason) {
        console.error(endpoint, reason);
        process.exit(1);
      }
      let result;
      try {
        result = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      } catch {
        fail("响应不是有效的 JSON");
      }
      if (result?.success !== true || result.data == null) fail("接口返回失败");
      const data = result.data;
      if (endpoint === "home" || endpoint === "content-index") {
        if (!Array.isArray(data.failed)) fail("缺少栏目状态");
        if (data.failed.length) fail("暂时无法读取的栏目 " + data.failed.join(", "));
      }
      if (endpoint === "home") {
        for (const kind of ["essays", "notes", "files", "shelf"]) {
          if (!Number.isInteger(data.stats?.[kind]?.count)) fail("缺少栏目统计 " + kind);
        }
      }
      if (endpoint === "content-index" && !Array.isArray(data.entries)) fail("缺少内容索引");
      if (endpoint === "content-version" && !(typeof data.version === "string" && data.version)) fail("缺少内容版本");
      if (endpoint.startsWith("favorites/counts?")) {
        const count = data.counts?.["deploy-probe"];
        if (!Number.isInteger(count) || count < 0) fail("缺少有效的收藏计数");
      }
    ' "$endpoint" < "$RESPONSE"
  done
}

case "${1:-}" in
  --public-api-only) check_public_api "$API"; exit 0 ;;
  '') ;;
  *) echo '用法 bash verify-deploy.sh [--public-api-only]' >&2; exit 2 ;;
esac

check_200 healthz "$API/healthz"
check_200 readyz "$API/readyz"
check_200 home "$SITE/"
html=$(cat "$RESPONSE")
js_pattern='/assets/index-[A-Za-z0-9_-]+\.js'
css_pattern='/assets/index-[A-Za-z0-9_-]+\.css'
[[ $html =~ $js_pattern ]] || { echo '首页缺少入口脚本。' >&2; exit 1; }
entry=${BASH_REMATCH[0]}
[[ $html =~ $css_pattern ]] || { echo '首页缺少样式表。' >&2; exit 1; }
css=${BASH_REMATCH[0]}
grep -o 'og:image" content="[^"]*"' "$RESPONSE"
check_200 entry "$SITE$entry"
check_200 css "$SITE$css"
check_200 admin https://admin.entroaxiom.com/
check_public_api "$SITE"

echo '数据库当前行数，可与本次发布的 baseline 文件对照。'
sudo -u postgres psql -X -v ON_ERROR_STOP=1 -tA entroaxiom -c "
  select 'guestbook=' || count(*) from guestbook union all
  select 'replies=' || count(*) from guestbook_replies union all
  select 'articles=' || count(*) from articles union all
  select 'files=' || count(*) from files union all
  select 'shelf=' || count(*) from shelf_items;
"
