// What the real data already tells us, and what more data would make possible.
export const DATA_IDEAS = [
  { now: true, data: '国土地理院の道路の縁（道幅）', can: '道ごとに「何人まで歩けるか」を出し、せまい所から詰まるのを見る' },
  { now: true, data: '国勢調査の250mメッシュ人口（年齢別）', can: '歩いて来る人の出発地と、高齢者の多い地区からの帰りの遅れを見る' },
  { now: true, data: '市の通行量調査（16地点・毎年11月）', can: 'ふだんの休日の人の流れを、数えた人数に合わせる' },
  { now: true, data: '国の人流オープンデータ（1km・月別）', can: '祭りの月とふだんの月の人の多さを比べ、来場者数の見積もりの目安にする' },
  { data: '防犯カメラ・AIカメラの人数（当日・数分ごと）', can: '当日の混み具合をこの3Dにそのまま映し、10〜15分先の混雑を予測して警備員に知らせる' },
  { data: 'JR三原駅の改札の時間別人数と臨時列車の時刻', can: '帰りの駅の待ち行列を正確に出し、「何分待ち」を案内する' },
  { data: '携帯電話の位置情報（モバイル空間統計、250m・1時間ごと）', can: '祭り当日の来場者の出発地と人数で、来る人の流れを実際に合わせる' },
  { data: '露店・ステージ・トイレの配置図', can: '露店で道幅がせまくなる所を正確に入れ、配置案ごとに混み方を比べる' },
  { data: '駐車場の入出庫の記録', can: '車で来る人の到着時刻と、帰りの車と歩行者が交わる危ない所を出す' },
  { data: '過去の来場者数と天気', can: '前日に当日の人出を予測し、警備員の人数を決める（雨なら何割減るか）' },
  { data: '警備員の位置（無線・GPS）', can: '計画どおりに立てているか、手薄な所はどこかを地図で確かめる' },
  { data: '過去の祭りの警備記録とカメラ映像（案内した場所・止めた時間・その時の人数）', can: '警備員1人がさばける人数、案内に従う人の割合など、いまは「想定」の数字を三原の実際の値に直す' },
  { data: '広島県DoboXの航空レーザー（点群）', can: '建物の本当の高さ、歩道と車道の境、段差や階段（車いす・ベビーカーが通れる道）を入れる' },
  { data: 'アプリの位置情報（本人の同意あり）', can: '人が集まり始めた所を早く見つけ、混む前に別の道へ案内する' },
];

const pct = (a, b) => Math.round((a / b - 1) * 100);
export function insights(city) {
  const out = [];
  const f = Object.fromEntries(city.flow1km.map((m) => [m[0], m[5]]));
  const north = f['51334086'], south = f['51334076'];
  if (north?.['202002_0_0'] && north?.['201911_0_0']) out.push(`<b>神明市の月は駅の北側の人出が多い</b>国の人流データでは、駅の北側（本町かいわい）の1kmメッシュの休日の昼の人口が、2020年2月（神明市の月）は ${north['202002_0_0'].toLocaleString()}人で、2019年11月の ${north['201911_0_0'].toLocaleString()}人より <b>${pct(north['202002_0_0'], north['201911_0_0'])}% 多い</b>。月の平均なので、祭りの3日間はもっと多いと考えられます。`);
  if (south?.['201908_0_0'] && south?.['201911_0_0']) out.push(`<b>駅の南側は、8月と11月でほぼ同じ</b>駅の南側のメッシュの休日の昼は 8月 ${south['201908_0_0'].toLocaleString()}人・11月 ${south['201911_0_0'].toLocaleString()}人（${pct(south['201908_0_0'], south['201911_0_0'])}%）。やっさ祭りは夜が中心のため、昼の月平均には出にくいようです。夜の人数のデータがあれば、祭りの夜の増え方を直接見積もれます。`);
  const sum = (k, i) => city.counts.reduce((s, c) => s + c[k][i], 0);
  out.push(`<b>中心市街地の休日の人通りは増えている</b>市の16地点の合計は、休日が ${sum('holiday', 0).toLocaleString()}人（平成26年）→ ${sum('holiday', 6).toLocaleString()}人（令和2年）で <b>${pct(sum('holiday', 6), sum('holiday', 0))}%</b>、平日は ${sum('weekday', 0).toLocaleString()}人 → ${sum('weekday', 6).toLocaleString()}人（${pct(sum('weekday', 6), sum('weekday', 0))}%）。`);
  const up = city.counts.map((c) => [c.name, c.holiday[6] - c.holiday[0]]).sort((a, b) => b[1] - a[1]).slice(0, 2);
  out.push(`<b>休日の人通りがいちばん増えた所</b>${up.map(([n, d]) => `${n}（+${d.toLocaleString()}人）`).join('、')}。駅前のキオラスクエア（令和2年完成）や港の側に人が流れるようになっています。`);
  const pop = city.pop250.reduce((s, p) => s + p[5], 0), old = city.pop250.reduce((s, p) => s + p[6], 0);
  const top = [...city.pop250].filter((p) => p[5] > 100).sort((a, b) => b[6] / b[5] - a[6] / a[5])[0];
  out.push(`<b>このあたりに住む人の ${Math.round(old / pop * 100)}% が65歳以上</b>（2020年国勢調査、250mメッシュ ${city.pop250.length}区画・${pop.toLocaleString()}人）。いちばん高い区画は ${Math.round(top[6] / top[5] * 100)}%。計算では、歩いて来る人のうちこの割合に合わせて、歩くのがゆっくりな人を混ぜています。`);
  let narrow = 0, all = 0; for (const e of city.graph.edges) { all += e[2]; if (e[3] < 40) narrow += e[2]; }
  out.push(`<b>歩ける道の ${Math.round(narrow / all * 100)}% は幅4m未満</b>（国土地理院の道路の縁から実測）。露店や見物の人が立つと、すぐにいっぱいになる道です。`);
  return out;
}
