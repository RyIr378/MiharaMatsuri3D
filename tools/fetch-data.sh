#!/bin/bash
# 元データの取得（raw/ に保存。raw/ は git に入れていません）
#   bash tools/fetch-data.sh && node tools/build-city.mjs
set -e
cd "$(dirname "$0")/.."
mkdir -p raw/estat raw/flow raw/city
# 1) 国土地理院 ベクトルタイル（z16）と標高タイル（dem5a z15）
NODE_USE_ENV_PROXY=1 node tools/fetch-gsi.mjs
# 2) e-Stat 2020年国勢調査 250mメッシュ人口（第1次メッシュ 5133）
curl -sSL -o raw/estat/T001142.zip "https://www.e-stat.go.jp/gis/statmap-search/data?statsId=T001142&code=5133&downloadType=2"
(cd raw/estat && unzip -o -q T001142.zip -d T001142)
# 3) 国土交通省 全国の人流オープンデータ（広島県 1kmメッシュ）
U=$(curl -sS "https://www.geospatial.jp/ckan/api/3/action/package_show?id=mlit-1km-fromto" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).result.resources.find(r=>r.name.startsWith("monthly_mdp_mesh1km_34"));console.log(r.url)})')
curl -sSL -o raw/flow/monthly_mdp_mesh1km_34.zip "$U"
(cd raw/flow && unzip -o -q monthly_mdp_mesh1km_34.zip -d monthly_mdp_mesh1km_34)
# 4) 三原市 第2期中心市街地活性化基本計画（通行量調査の表は p.21。数値は tools/build-city.mjs に転記済み）
curl -sSL -o raw/city/153292.pdf "https://www.city.mihara.hiroshima.jp/uploaded/attachment/153292.pdf"
echo done
