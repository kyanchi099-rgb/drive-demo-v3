# drive-demo v3 変更履歴（エンタメ強化 + 音響リアリティ向上）

v2 の手続き生成 3D ドライブデモに、はつねの新セリフ 27 本、控えめな演出強化、Web Audio エンジン音の
負荷・倍音・フィルタ連動を追加しました。外部アセットは引き続きゼロ、ビルド不要のクラシック script 構成のままです。
第2弾として、起動直後の「出発シーケンス」と `G` キーの「到着／再出発シーケンス」を追加しています（→「第2弾改修」節）。

## 変更ファイル

| ファイル | 変更内容 |
| --- | --- |
| `js/main.js` | 新セリフ 27 本と新カテゴリ、タイプライタ表示、FOV / スピードブラー / トランジション演出、音響への勾配渡し |
| `js/audio.js` | エンジン倍音・吸気バンド・負荷（加速 + 勾配）、タイヤ 3 レイヤー追加、風切り高域、雨の速度連動 |
| `js/sky.js` | 合成シェーダに `uTransition`（天候・バイオーム変化時の「ひと呼吸」）を追加 |
| `js/renderer.js` | `uTransition` を合成パスへ渡す（uniform が無い場合はスキップ） |
| `index.html` | 吹き出しのタイプライタ用カーソル / 折り返し / 余白、HUD ラベルの変化パルス |
| `README.md` | セリフ本数・カテゴリ・演出・サウンドの記述を v3 に合わせて更新 |
| `CHANGELOG-v3.md` | 本ファイル（新規） |

変更していないもの: `js/math.js`, `js/road.js`, `js/structures.js`, `js/terrain.js`, `js/mesh.js`, `js/shaders.js`、
自動運転の速度式・天候遷移・乱数シード系・カメラ 9 種の構成・ファイル構成。

---

## 1. セリフ（`js/main.js`, `index.html`）

`hatsune-sweet-lines.md` の全 27 本を既存の `HAT_LINES` 抽選バッグへ追加（既存セリフは削除なし）。
カテゴリは 14 → **19**、総本数は 250 → **277** 本。全 27 本が main.js に原文どおり（文末の「。」を除く既存表記に合わせて）存在することを機械照合済み。

### 追加先

| 区分 | 本数 | 追加先 / 発火条件 |
| --- | --- | --- |
| 出発 | 3 | `start`（4 → 7 本）。既存どおり開始約 2.6 秒後に 1 回。 |
| 走行中・景色 | 5 | 新カテゴリ `scenery`。開始 26〜48 秒後に初回、以降 52〜94 秒おき。`startDone` 後かつトンネル外のみ。 |
| カーブ | 2 | 新カテゴリ `curve`。`|SIM.steer| > 0.0115` を 0.35 秒以上維持したら発火。直線（`< 0.0045`）で再アーム。 |
| 加速 | 1 | 新カテゴリ `accel`。`SIM.accel > 1.0` かつ `SIM.boost < 0.4`（ブースト演出と重複させない）。`accel < 0.6` で再アーム。反応が短いので最短間隔のみ 8 秒。 |
| 甘い・ラブラブ | 8 | 新カテゴリ `sweet` の専用プール。開始 40〜66 秒後に初回、以降 38〜72 秒おき。トンネル外のみ。 |
| 晴れ | 2 | 既存 `weather.clear`（8 → 10 本）。 |
| 雨 | 2 | 既存 `weather.rain`（8 → 10 本）。 |
| 夕方 | 2 | 既存 `phase.dusk`（10 → 12 本）。 |
| 到着・締め | 2 | 新カテゴリ `arrival`。街（`Cities.at`）へ進入した瞬間、前回到着から 2.2 km 以上離れていれば `city` の代わりに発火し、`city` と交互になる（`arrivalCount <= cityCount` のとき到着を優先）。 |

### 優先度と抽選

- 既存トリガー（分岐・街・バイオーム・昼夜・天候・雷・ブースト・トンネル・橋・マイルストーン）は**従来の順序のまま**。
- 新規の `curve` / `accel` はマイルストーンの直後、`scenery` / `sweet` はその直後、`idle` の直前（イベント系よりも低く、雑談より高い）。
- 通常の連続表示間隔は既存どおり 20 秒。`accel` のみ 8 秒、`arrival` は `city` と同じ 0.8 秒。
- `scenery` / `sweet` の次回時刻は `prand()` を 1 回だけ使って決める。乱数ストリーム自体は既存の
  `M.rng(DD.mixSeed(DD.seed, 0xba7c0de1))` をそのまま共有し、テレポート時の `PASS.resync` でも新しいタイマーと検出器を初期化する。
- トンネル内では `scenery` / `sweet` は発火しない（既存の天候系と同じ抑制方針）。`curve` / `accel` は運転反応としてトンネル内でも可。
- テストの実測（seed=12345, 30 fps, 900 秒 / 約 30 km）での自然な発話回数:
  `start 1 / curve 8 / scenery 7 / sweet 6 / arrival 2 / accel 1 / city 2`（既存の bridge 5, weather 15, thunder 15, fork 5 と共存）。
- `startDone` 前は `curve` / `accel` / `scenery` / `sweet` を発火させず、出発の挨拶が先に出るようにした。

### 吹き出しのタイプライタ表示（`index.html`, `js/main.js`）

- `trySay` 時は最終的な吹き出し幅を `minWidth` に先に確保してから、本文を毎秒約 30 文字で 1 文字ずつ表示。
  長い新セリフ（最長 60 文字超）でも幅が踊らず、`max-width` の範囲で折り返す（`white-space: normal; overflow-wrap: anywhere`）。
- 表示中は `#hatsune.typing` が付き、本文末尾に `▍` のカーソルが 0.62 秒周期で点滅。完了時に自動で外れる。
- 入退場は既存の 0.45 秒フェード + 8px スライドを維持し、`.on` 時に枠と光彩をわずかに強めた。
- `hideBubble` / `PASS.sayEnabled`（`N` キー）/ `bubbleDur` のロジックは従来どおり。デバッグ API `DriveDemo.passengerInfo().speech` に
  `typing` / `typed` を追加（既存キーは互換維持）。

---

## 2. 演出強化（`js/main.js`, `js/sky.js`, `js/renderer.js`, `index.html`）

### 加速・速度感

- **FOV**: 従来の `speedK * 5.5 + boost * 3.0` に、アクセル項 `+2.6 * clamp(accel / 4.2, 0, 1)` と減速時の戻り `-0.9 * clamp(-accel / 4.2, 0, 1)` を追加。
  平滑の速さもアクセル時に少しだけ上げ（`3.0 + accelUp * 1.8`）、踏み込みでぐっと伸び、アクセルオフで落ち着く。リレーカメラは従来どおり独自。
- **追走カメラ**: 距離が `1 + 0.045 * speedK + 0.03 * boost + 0.035 * accelUp` 倍に少しだけ伸びる（フード / 車載 / リレーは不変）。
- **スピードブラー**: 合成パスの放射ブラーを、ブースト時のみから
  `boost * clamp(speed/42, 0, 1) + 0.16 * clamp((speed-26)/20, 0, 1) + 0.20 * accelUp * clamp(speed/38, 0, 1)` に変更。
  高速度域でごく控えめにかかり、加速中に少しだけ強まる（`sim.speedBlur` の shader 係数は従来の 0.045 のままなので過剰にならない）。
- **ビネット**: 高速度とブーストで `+0.05` / `+0.04` だけ深くなる（0.42 ベース）。

### 場面転換・天候変化の「ひと呼吸」

- `FX.transition`（0〜0.85）を `update` で指数減衰させ、`renderer.endFrame` の `post.transition` → 合成シェーダの `uTransition` へ。
  合成 FS では周辺を最大 10% だけ落とし、中心にごくわずかなブルーグレーのリフトを重ねる。`uTransition` 未定義の環境でも
  `if (P.composite.u.uTransition)` で安全にスキップ。
- 天候（`WX.target`）やバイオーム名が変わった瞬間、HUD の `#weather` / `#biome` に `bump` クラスを付けて
  1.25 秒の暖色パルス（`@keyframes labelpulse`）を 1 回再生。連続変化時は `offsetWidth` 読みでアニメーションを再始動。
- 既存のトンネル・昼夜・天候ブレンドの滑らかな遷移はそのまま。やりすぎない範囲に留めた。

---

## 3. サウンド（`js/audio.js`, `js/main.js`）

すべて Web Audio の実行時合成のみ。既存のバス構成（`dry` / `revSend` / `levels()` / `playThunder` / `passBy` 等）は互換維持。

### エンジン

- ノコギリ波を 3 本 → **4 本**（基本・2 倍・0.5 倍サブ・**3 倍**）に拡張し、`tanh` ウェーブシェイパ前のミックスを厚くした。
- 歪ませた信号の一部を **吸気バンド**（バンドパス：`240 + engFreq * 5.4 + load * 420` Hz、Q 1.8）に通してローパスへ戻し、
  負荷でゲインと中心周波数が動くようにした。
- **負荷 `engLoad`** を新設: `0.28 + 0.48 * boost + 0.32 * accelPos + 0.13 * climb - 0.14 * accelNeg` を平滑化し、
  モーション（停止時は 0.25 倍）でゲート。`accelPos = clamp(accel / 3, 0, 1.25)`、`climb = clamp(grade * 9, -1, 1)`。
- `main.js` から `st.grade = SIM.paused ? 0 : Road.dy(SIM.s)` を渡す（`Road.dy` は既存の勾配取得と同じ）。
- rpm / 発火周波数、ローパス遮断周波数、エンジン音量、ウェーブシェイパ前ゲイン、吸気バンドゲインが
  すべて負荷と速度に連動。減速（エンジンブレーキ）では負荷が下がって音が細くなる。一時停止時は従来どおり低いアイドル。
- 実測（モック AudioContext での定常値、30 m/s 中心）:
  `idle load 0.070 / cruise 0.280 / accel 0.653 / brake 0.175 / uphill(+0.08) 0.374 / downhill 0.186 / boost 0.973`。
  同じ速度でもアクセルと坂で音色・音量が変わることを確認。

### タイヤ / 路面

- 既存のロードノイズ（ピンク + ローパス）とトレッドヒスに加えて、
  - **トレッドロア**: ブラウンノイズ 140〜300 Hz のバンドパス（速度・ブースト・負荷で上昇）
  - **雨天スプレー**: ホワイトノイズ 2.4〜3.3 kHz のハイパス（`rainK` と速度連動、トンネルで減衰）
  - **雪の踏みしめ**: ピンクノイズ 700〜1.2 kHz のバンドパス（雪原バイオームと速度連動）
  の 3 レイヤーを追加。雨の日はロードノイズとヒスも少し強まる。雪原では従来どおりヒスを抑える。

### 風・雨・雷

- 走行風の帯域ノイズに、高速度域の **高域風切り** `0.022 * speedK^2 * gust` を追加（ブースト時の既存高域は 0.10 → 0.085 に微調整）。
- 風・路面フィルタの遮断周波数にも負荷を少し反映。
- 雨のヒス / 本体レイヤーに速度係数 `1 + 0.18 * speedK` を追加（走ると雨が強く当たる）。雷鳴・雨の 3 層構成・トンネル減衰は従来どおり。
- `levels()` に `engLoad` / `grade` を追加（既存キーは不変）。`DriveDemo.audioInfo()` から確認可能。

---

## 4. 既存動作の保持

- **seed 再現性**: 乱数は既存のシード付きストリームのみ。新規の `prand()` 呼び出しは `resync` と `scenery` / `sweet` の次回時刻設定（タイマー満了時）に限定。
  既存トリガーの抽選順序・`pickLine` のシャッフルバッグ・`idleGap` の式は変更していない。
- **天候システム / 自動運転**: 速度式（クルーズ 31.5 ± 5 + ブースト +11）、`WX` の遷移・重み・手動固定、`?weather=`、`W` キーは未変更。
- **カメラ**: 9 種の切替、リレーカメラ、ポーズ時の扱いは未変更（FOV と追走距離に補正項を足しただけ）。
- **デバッグ API**: 既存の `DriveDemo.*` は維持し、`speech.typing` / `speech.typed` を追加。
- **ファイル構成 / 外部アセット**: 変更なし（`index.html` + `js/*.js` のみ、画像・音声・フォント・ビルドツールなし）。

---

## 5. 確認結果

### 構文チェック

Node.js v22.14.0 の `node --check` を全 JS ファイルに実行し、すべて OK。

```
OK js/audio.js
OK js/main.js
OK js/math.js
OK js/mesh.js
OK js/renderer.js
OK js/road.js
OK js/shaders.js
OK js/sky.js
OK js/structures.js
OK js/terrain.js
```

### セリフ原文の照合

`hatsune-sweet-lines.md` の箇条書き 27 本すべてが `js/main.js` に存在することをスクリプトで照合（missing: 0）。
`HAT_LINES` の静的集計: **19 カテゴリ / 277 本**。

### 音響ハーネス（モック `AudioContext` + 実 `math.js` / `audio.js`）

`idle / cruise / accel / brake / uphill / downhill / boost / fast` の 8 条件を各 4 秒分更新し、
`levels()` の全値と主要ノードのパラメータが有限値であることを確認。雨天・雪原の追加レイヤー、`playThunder` / `passBy` / `thump` / 鳥・虫・フクロウのワンショットも例外なく実行。

```
idle     load 0.070 cut 200  hz 26.0 engG 0.075 road 0.000 hiss 0.000 mid 0.000 wind 0.000 windHi 0.000
cruise   load 0.280 cut 1157 hz 82.2 engG 0.181 road 0.321 hiss 0.522 mid 0.229 wind 0.192 windHi 0.005
accel    load 0.653 cut 1310 hz 85.2 engG 0.210 road 0.328 hiss 0.522 mid 0.244 wind 0.294 windHi 0.008
brake    load 0.175 cut 1115 hz 81.4 engG 0.173 road 0.319 hiss 0.522 mid 0.224 wind 0.285 windHi 0.008
uphill   load 0.374 cut 1196 hz 82.9 engG 0.189 road 0.323 hiss 0.522 mid 0.233 wind 0.273 windHi 0.007
downhill load 0.186 cut 1119 hz 81.5 engG 0.174 road 0.319 hiss 0.522 mid 0.225 wind 0.239 windHi 0.006
boost    load 0.973 cut 1535 hz 55.3 engG 0.320 road 0.590 hiss 1.166 mid 0.556 wind 0.323 windHi 0.065
fast     load 0.280 cut 852  hz 49.9 engG 0.206 road 0.455 hiss 0.734 mid 0.363 wind 0.377 windHi 0.013
rain     spray 0.433 rainHi 0.091 rainMid 0.149 rainLow 0.044
snow     crunch 0.517 road 0.236 hiss 0.268
ALL AUDIO CHECKS PASSED
```

### メインハーネス（モック DOM / WebGL、実 `math.js` / `road.js` / `structures.js` / `terrain.js` / `mesh.js` / `main.js`）

`?seed=12345`、30 fps 相当で 900 秒（約 30 km）をシミュレーション。例外・NaN なし。発話は合計 67 回:

```
start 1 / bridge 5 / weather 15 / thunder 15 / fork 5 / curve 8 / scenery 7 /
arrival 2 / sweet 6 / city 2 / accel 1
  scenery の例: 「海が見えてきましたね。潮の香りがします。ご主人様と…」
  curve   の例: 「カーブですよ、ご主人様。わたしはしっかりと見守ります…」
  accel   の例: 「加速しましたね。風が気持ちいいです。わたしも少しだけ…」
  sweet   の例: 「ご主人様、わたしはご主人様が大好きです。今日も隣に…」
  arrival の例: 「到着しましたね。今日は楽しいドライブでしたね。…」
  weather:clear 3 回（新セリフ 2 本を含む）/ weather:rain 2 回（新セリフ「雨音って、なんだか落ち着きますね」を含む）
```

- タイプライタ: 発話中に `typing=true` と途中文字数（`typed < text.length`）を観測。
- 演出: `post.speedBlur` / `post.transition` がシェーダへ渡り、`transition` の最大値 0.85（天候・バイオーム変化時）を観測。
  追走カメラの FOV は 58.7〜67.5° の範囲で滑らかに変化。
- `st.grade` が `Road.dy` の値（先頭フレームで 0.025 付近）として `audio.update` に渡ることを確認。
- 注意: `phase.dusk` は 900 秒の deterministic ランでは夕方時間帯が短く、他のイベントに枠を取られて発話は 0 回だった
  （夕方 2 本は既存 `phase.dusk` プールへの追記であり、抽選経路自体は従来の `phase` トリガー）。
- 環境: システムに Node が無いため、Node v22.14.0 を `/tmp/opencode/node` に展開して検証に使用（プロジェクトには追加していない）。

### 実ブラウザでの手動確認（推奨）

自動テストは WebGL / DOM / AudioContext をモックしたため、見た目と聴感は実ブラウザで確認してください。

1. `serve.ps1`（または任意の静的サーバー）で `index.html` を開く。
2. 吹き出しが 1 文字ずつ表示され、カーソルが点滅 → 完了で消えること。長いセリフが折り返しても HUD を崩さないこと。
3. 走行中に `curve` / `scenery` / `sweet` が時々出ること、`?weather=rain` / `?weather=clear` で新セリフが出ること、
   街進入で「到着」セリフが交互に出ること。
4. 加速・減速・登坂でエンジン音の太さ / こもりが変わること、雨天で水しぶき、雪原で雪の踏みしめが聴こえること。
5. 天候やバイオームが変わった瞬間に HUD ラベルが一瞬光り、画面がごくわずかに「ひと呼吸」すること。
6. `?seed=...` を固定して 2 回開き、同じセリフが同じ順で出ること（再現性）。

---

## 第2弾改修: 出発・到着シーケンス

起動直後の「出発シーケンス」と、`G` キーによる「到着／再出発シーケンス」を追加しました。
第1弾までの機能・数値（セリフ 277 本、演出、音響、seed 再現、天候システム）はそのまま維持しています。

### 変更ファイル（第2弾）

| ファイル | 変更内容 |
| --- | --- |
| `js/main.js` | `SEQ` / `TRIP` の状態機械、`updateTrip`、`step` / `updatePassenger` のゲート、`G` / any-key 入力、HUD 状態表示、デバッグ API、`st.engineOn` の受け渡し |
| `js/audio.js` | `playStarter` / `stopStarter` / `playEngineStop`、`engineOn` に連動した `engineMix`（エンジン無音化）、`levels()` に `engineMix` / `starter` を追加 |
| `index.html` | `#cluster .meta` に `#drivestate`（状態表示）と CSS、`#keys` に `G` / any-key の案内を追記 |
| `README.md` | 操作表・自動走行の内容・セリフ発火条件・サウンドの記述を第2弾に合わせて更新 |
| `CHANGELOG-v3.md` | 本節を追記 |

変更していないもの: `js/math.js`, `js/road.js`, `js/structures.js`, `js/terrain.js`, `js/mesh.js`, `js/shaders.js`, `js/sky.js`, `js/renderer.js`、
セリフ本文・本数（`HAT_LINES` 277 本のまま。`start` 7 本・`arrival` 2 本を再利用）、天候 `WX` のロジック、カメラ 9 種、ファイル構成、外部アセットなし。

### 1. 状態機械（`js/main.js`）

`TRIP`（`phase` / `t` / `engineOn` / `intro` / `starterPlayed` / `cue` / `cueAt`）と `SEQ`（タイムライン定数）を新設し、
`step(dt)` の先頭で `updateTrip(dt)` を呼びます。`phase` は `starting` → `driving` → `arriving` → `stopped` の 4 状態で、
速度・加速度・ブーストは `driving` のときだけ既存の自動走行式が担当します（`starting` / `arriving` / `stopped` では既存式を止める）。

**出発シーケンス**（起動直後、および停車中に `G` を押したとき）

| 時刻（phase 開始から） | できごと |
| --- | --- |
| 0.00 s | 停車・エンジン停止（`engineOn=false`）。`starting` 開始と同時にセルモーター音 `playStarter(0.82)` を予約 |
| 0.74 s | 点火（`engineOn=true`、`stopStarter()`）。アイドリング音へクロスフェード |
| 1.45 s | はつねの出発セリフ（`start` カテゴリ）をアイドリング中に表示 |
| 2.45 s | ブレーキを離して発進。アクセルは 0.90 s かけて smoothstep で立ち上げ（最大 4.0 m/s²） |
| 6.40 s | 約 15 m/s で通常の自動走行式へ引き継ぎ（`driving`）。以後は既存どおり |

**到着シーケンス**（走行中に `G`）

| 経過 | できごと |
| --- | --- |
| 0.00 s | `arriving`。ブーストを切り、0.30 s はコースト |
| 0.30 s〜 | `dec = min(4.5, 2.6 + 0.40 * speed)` m/s² で滑らかに減速（高速域は 4.5 m/s² で抑え、停車間際は 2.6 m/s² 程度で穏やかに止まる） |
| 速度 ≤ 0.15 m/s | `stopped`。速度・加速度・ブーストを 0 に固定し、`playEngineStop()` を鳴らす |
| 停車 +0.55 s | はつねの到着セリフ（`arrival` カテゴリ）を表示 |
| 停車中に `G` | `enterStarting(false)` で同じ出発タイムラインを再実行（セル → 点火 → `start` セリフ → 発進 → `driving`） |

- 実測（モック、30 fps）: 起動→走行 6.4 s、巡航 28.8 m/s からの到着は 6.57 s、32.7 m/s からは 7.83 s、ブースト中の 41.1 m/s からは 9.70 s。
- 速度 HUD（`#spd`）は停車中 `000`。`step()` のそれ以外の処理（道路フレーム・レーン・対向車・天候更新・チャンク生成）は停車中も通常どおり進む。

### 2. 入力（`G` / any-key スキップ）（`js/main.js`）

- **`G`（`KeyG`）**: `driving` → `arriving`、`stopped` → `starting`（再出発）。`starting` / `arriving` 中の `G` は無視（連打しても状態が壊れない）。
- **任意のキー（起動直後の `starting` かつ `intro` のみ）**: `skipIntro()` で `engineOn=true`・`driving`・速度 13 m/s の助走・未表示なら `start` セリフを即表示・`stopStarter()`。`e.repeat` の長押しリピートは無視。スキップに使ったキー自体は消費される（`W` でスキップしても天候は変わらず、次の `W` から通常動作）。
- 到着・停車・再始動中は any-key スキップをしないので、`W`（天候）・`T`（時刻）・`C`（カメラ）・`H`・`B`・`N`・`M`・`P`・`F`・`V` はそのまま動作する。停車中も `WX` の天候ブレンドは進む。
- 一時停止 `P` 中は `step` が止まるためシーケンスのタイマーも凍結し、解除後に続きから再開。起動直後に `P` を押した場合は any-key スキップが優先（スキップのみでポーズはしない）。

### 3. はつねのセリフ（`js/main.js`）

- 既存の `trySay(cat, key, km, minGap)` を `minGap=0` で呼ぶスクリプト cue（`TRIP.cue` / `TRIP.cueAt`）を `updatePassenger` の自動トリガーより前に追加。`start` は `PASS.startDone=true` も設定。
- 抽選は既存の `prand()`（`M.rng(DD.mixSeed(DD.seed, 0xba7c0de1))`）のみ。新しい乱数ストリームや追加の `prand()` 呼び出しは無く、再出発時は同じシャッフルバッグから次の 1 本を引く。
- `phase !== 'driving'` の間は自動トリガー（city / fork / biome / phase / weather / thunder / boost / traffic / tunnel / bridge / milestone / curve / accel / scenery / sweet / idle）をすべて止め、
  検出器・タイマー（`prevBiome` / `phase` / `weather` / `tunnelIn` / `bridgeIn` / `boostArmed` / `curveArmed` / `accelArmed` / `inCity` 等）を毎フレーム実状態へ同期する。
  これにより、停止中に `W` / `T` で変えた天候・時刻や、通過した街・バイオームが再発進時に一斉に発話されない。
  `sceneryNext` / `sweetNext` は最低でも再開の 14 s / 22 s 後へ繰り下げ、`WX.pendingThunderSay` はクリアする。
- 旧 `PASS.startAt = 2.6` の 1 回限り発火は削除し、起動時・再出発時の両方を cue に統一（`PASS.startDone` はアイドリング雑談の前提として継続使用）。

### 4. サウンド（`js/audio.js`, `js/main.js`）

- `playStarter(dur)` / `stopStarter(fade)`: 低いノコギリ波（42→56 Hz）+ バンドパスしたホワイトノイズを、`dur / 0.105` 回の圧縮パルスで刻んでセルモーターの「キュルキュル」を合成（約 0.8 秒、`fxSum` バス）。点火・スキップ時は `stopStarter()` で短くフェードアウト（`_starter` を保持し二重再生を防止）。
- `playEngineStop()`: 66→17 Hz へ下降するノコギリ波 + 低い「ドスン」（2 オシレータのワンショット）。
- `update(dt, st)`: `st.engineOn !== false` を既定として `engineMix` を平滑化（点火 6.5/s、停止 4.5/s）。オフの間は `engLoad=0`・発火周波数 10 Hz・エンジンゲイン 0 でエンジン音が無音になり、点火後はアイドル（26 Hz / ゲイン 0.075）から立ち上がる。既存の負荷・倍音・吸気・タイヤ・風・雨の式は不変。
- `main.js` は `audio.update` に `engineOn: TRIP.engineOn` を渡す。`levels()` に `engineMix` / `starter` を追加（既存キーは不変）。セル音を初回フレームから予約できるよう、初期化直後にも `audio.start()` を呼ぶ（`start()` は冪等。自動再生ポリシーで保留された場合は従来どおり最初の操作で解除）。

### 5. HUD（`index.html`, `js/main.js`）

- `#cluster .meta` に `#drivestate` を追加し、`updateHud`（0.15 s 周期、値が変わったときだけ書き込み）で表示:
  `エンジン始動中` / `再始動中` / `減速中` / `停車中 · Gで再出発` / `走行中`。
  `driving` 以外は `.active`（暖色）、`stopped` は `.stopped`（アクセント色）で、さりげなく色が変わる。
- `#keys` に `G arrive / restart` と `any key skip start-up` を追記。初期 HTML の `#drivestate` は `エンジン始動中`。

### 6. デバッグ API（`window.DriveDemo`）

- `driveInfo()`（`phase` / `t` / `engineOn` / `intro` / `cue` / `speed` / `accel` / `boost` / `state` / `startDone`）を追加。
- `arrivalKey()`（`G` と同じ切替、戻り値は切替後の `phase`）、`skipIntro()`（実行できたら `true`）、`trip` / `seq` 参照を追加。既存 API は不変。

### 確認結果（第2弾）

環境: Node.js v22.14.0（`/tmp/opencode/node`）、モック DOM / WebGL2 / AudioContext（第1弾と同水準。ハーネスはプロジェクト外の `/tmp/opencode` に置き、プロジェクトには追加していない）。

**構文チェック**: 全 10 ファイル（`js/math.js`〜`js/main.js`）に `node --check` を実行し、すべて OK。

**メインハーネス（`?seed=12345`、30 fps 相当）**

1. 出発 → 走行 → `G` 到着 → 停車中のキー操作 → `G` 再出発:
   - 0.0 s: `starting` / 停車 / `engineOn=false`。0.5 s: セル音アクティブ・`engineMix 0.11`・停車のまま。1.0 s: 点火済み・`engineMix 0.83`・停車のまま。2.0 s: `start` セリフ表示中（タイプライタ途中、`typed < text.length`）・停車のまま。3.0 s: 0.57 m/s・加速度 2.55 m/s² で発進開始。6.7 s: `driving`・15.3 m/s・HUD `走行中`。
   - `G`（32.7 m/s から）→ `arriving`（減速中の速度は単調減少、再加速なし。7.83 s で停車）→ 停車。`engineOn=false`・`engineMix` 減衰（停車直後 0.86 → 1.7 s 後 0.00）・HUD `停車中 · Gで再出発`・`#spd` は `000`・停車 0.55 s 後に `arrival` セリフ 1 本。
   - 停車中に `W`（天候切替）/ `T` / `C` / `H`: すべて動作。車は停止位置のまま（`s` 不動・速度 0）、余計な自動発話なし、天候ブレンドは進行。
   - `G` → 再始動（セル音 → 点火 → HUD `再始動中` → 1.45 s 後に `start` セリフ 1 本 → 発進 → 6.4 s で `driving`・HUD `走行中`）。再開後 20 秒走行も例外・NaN なし。
   - 発話カテゴリ: `start 2 / accel 2 / arrival 1`（`start` は起動時の 1 本と再出発時の 1 本が別のセリフ）。
2. 起動直後の任意キー（`W`）でスキップ: `driving`・13 m/s から開始、`engineOn=true`、`start` セリフ 1 本、スキップに使ったキーは消費され天候は不変。次の `W` は通常動作。スキップ後の `G` も動作し、10 秒後も `driving` で巡航。
3. seed 再現（入力なし 120 秒を 2 回）: `time 119.9833 / s 8433.2743 / speed / dayT / weather` と発話 13 件の時刻・カテゴリ・本文が完全一致。

**エッジハーネス（7 シナリオ、すべて例外・NaN なし）**

- `G` 連打: `arriving` 中の `G` は無視、`stopped` での `G` は再始動、再始動中の `G` も無視。そのまま `driving` へ復帰。
- ブースト中の 41.1 m/s から `G` → 速度は単調減少、9.70 s 後に停車し `arrival` セリフ 1 本。
- `arriving` 中の `W` / `T` / `C` が動作し、そのまま停車まで完了。`N`（セリフ OFF）中の到着は無発話（ON に戻すと再出発の `start` から復帰）。`M` 消音中の再出発も例外なし。
- 一時停止 `P`: `arriving` 中・再始動中のタイマーと速度が完全に凍結し、解除後に継続。起動直後の `P` は any-key スキップとしてのみ働く。
- 停車中に `T`×6・`W`×6 で時刻・天候を変えても自動発話は出ず、再出発後は `start`（+1.47 s）→ `accel`（+9.47 s）→ `curve`（+29.47 s）→ 以降通常ペース。停止前の変化の一斉発話なし。
- `DriveDemo.skipIntro()`（1 回目 `true` / 2 回目 `false`）・`arrivalKey()` の戻り値、`e.repeat` 付き keydown ではスキップしないこと、`visibilitychange` 中の安全動作。

**音響ハーネス（モック `AudioContext` + 実 `math.js` / `audio.js`）**

- `engineOn:false`: 0.5 s で `engineMix 0.105`・`engBus 0`・`engLoad 0.019`・`engHz 10.2`、2 s で `engineMix 0`・`engLoad 0`。点火後 2 s で `engineMix 1.00`・`engBus 0.075`・`engHz 26.0`（アイドル）。
- 巡航 30 m/s: `engLoad 0.280`・`engBus 0.179`・`engHz 76.1`・`engCut 1095`。減速中は 0.075 / 26 Hz のアイドルへ戻る。
- `playStarter(0.82)` → `stopStarter()` → `playEngineStop()` を 2 サイクル実行して例外なし。エンジン停止中の `playThunder` / `passBy` / `thump` と荒天レイヤーも安全。`levels()` の全キーが有限値。

**900 秒回帰（`?seed=12345`、30 fps、27000 フレーム、入力なし）**

例外 0・NaN 0、最終 `t=899.98 s / s=34383.6 m / speed=35.0 m/s / weather=snow`、`phase=driving`。発話 67 件:

```
start 1 / accel 2 / bridge 4 / curve 7 / scenery 7 / arrival 2 / sweet 5 / city 2 /
weather 15（storm 2, snow 4, rain 2, cloudy 3, clear 3, fog 1）/ thunder 15 /
fork 5（left 4, right 1）/ tunnelIn 1 / biome:FOREST 1
初回 start: 1.48 s「今日のドライブも、ご一緒させてくださいね」
```

起動直後の出発シーケンス（6.4 s）を含むため、初回 `start` の時刻と以降のイベント時刻は第1弾からわずかに後ろへずれるが、カテゴリ構成・発話ペースは第1弾と同水準。

### 実ブラウザでの手動確認（推奨）

モック検証のため、見た目と聴感は実ブラウザで確認してください。

1. ページを開くと停車状態からセルモーター音 → アイドリング → はつねの出発セリフ → ゆっくり発進、の約 6.4 秒で自動走行に入ること。HUD の状態表示が `エンジン始動中` → `走行中` に変わること。
2. 起動直後に任意のキーを押すと即座に走行へスキップし、`start` セリフが 1 本出ること。
3. 走行中に `G` → 自然に減速して停車、エンジン停止音、少し遅れて到着セリフ。HUD が `減速中` → `停車中 · Gで再出発` に変わること。
4. 停車中に `W` / `T` / `C` などが普通に効き、もう一度 `G` でセル音 → 出発セリフ → 発進 → 走行へ戻ること（HUD `再始動中` → `走行中`）。
5. `M` / `N` / `P` の併用、`?seed=...` 固定で 2 回開いたときの再現性も確認してください。

---

## レビュー修正ラウンド（v3 第1弾＋第2弾）

`REVIEW-v3.md` の指摘に対する修正ラウンドです。対象は必須 M1・推奨 T1・任意 A8 の採用分のみで、その他の挙動は変更していません。

### 変更ファイル

| ファイル | 変更内容 |
| --- | --- |
| `js/main.js` | M1: 対向車セリフを `TRIP.phase === 'driving'` のときだけ抽選・発話するようゲート。T1: 非 driving 同期と driving 引き継ぎ直後の `PASS.accelArmed` を `false` に統一。A8: HUD の到着 / 再出発ボタンのラベル・有効状態の更新とクリック / タップ処理を追加 |
| `index.html` | A8: HUD 左下 `#cluster .meta` にタップ可能な `#tripbtn`（到着 / 再出発）を追加し、既存パネルに馴染むスタイルと `#hud.hide` 時の無効化を追加 |
| `README.md` | タッチ操作の節に、HUD の到着 / 再出発ボタンの説明を追記 |
| `CHANGELOG-v3.md` | 本節を追記。あわせて第2弾 §3 の非 driving 停止トリガー列挙に `traffic` を追加 |

### 1. M1: 対向車（traffic）の TRIP ゲート（`js/main.js`）

- `step()` の対向車すれ違い判定を
  `TRIP.phase === 'driving' && prevS > prevPlayerS && tc.s <= SIM.s && PASS.startDone && prand() < 1 / 3`
  の順に変更しました。
- `TRIP.phase !== 'driving'` の間は短絡評価で `prand()` のサイコロ自体を振らず、`trySay('traffic')` も呼びません。
  到着減速中・停車中の対向車ですれ違っても発話せず、到着 cue との上書き競合も起きません。
  再出発後の乱数・`idleGap` の履歴も非 driving 中は消費されません。
- 第2弾 §3 の「`phase !== 'driving'` の間は自動トリガーをすべて止め」列挙に `traffic` を明記しました。

### 2. T1: 出発・再出発直後の加速セリフ（`js/main.js`）

- 非 driving 中の検出器同期（`updatePassenger` の `phase !== 'driving'` 分岐）で `PASS.accelArmed = false` に統一し、
  `updateTrip` の `driving` 引き継ぎ時と `skipIntro()` でも `PASS.accelArmed = false` を明示しました。
  `PASS.resync` 時も非 driving なら `false`（driving 中は従来どおり `true`）としています。
- これにより、発進加速（`launchAccel`）を拾って `start` の 8 秒後に必ず同じ `accel` セリフが出る挙動はなくなり、
  走行中に `SIM.accel < 0.6` まで落ち込んで再アームされた後の通常の加速反応に委ねられます。

### 3. A8 採用: タッチ端末向けの到着 / 再出発ボタン（`index.html`, `js/main.js`, `README.md`）

- HUD 左下の `#cluster .meta` に小さな `#tripbtn` ボタンを追加しました。
  既存の `#boost` に近い暖色アクセントの枠・背景・文字組みで、`pointer-events: auto` により HUD 上でもタップできます。
- ラベルは `driving` で「到着」、`stopped` で「再出発」、`starting` で「始動中 / 再始動中」、`arriving` で「減速中」に切り替わります。
  `driving` / `stopped` 以外では `disabled` になり、`G` キーと同じく連打しても状態が壊れません。
- クリック / タップで `audio.unlock()` と `toggleArrivalKey()` を実行します。ボタン上の `pointerdown` / `touchstart` は
  伝播を止め、背後のキャンバスのタップ（カメラ切替）とは競合しません。`#hud.hide` 中はボタンのポインター操作も無効化しています。
- `README.md` のタッチ操作節に、ボタンのラベルと動作・無効になる状態・カメラ切替と干渉しないことを追記しました。

### 確認結果（修正ラウンド）

環境: Node.js v22.14.0（`/tmp/opencode/node`）、既存モックハーネス（`/tmp/opencode/test_v3b.js`, `test_edge_v3b.js`, `test_audio_v3b.js`）と追加プローブ。

- **構文チェック**: `js/*.js` 全 10 ファイルで `node --check` がすべて OK。
- **メインハーネス**: `ALL MAIN HARNESS CHECKS PASSED`（出発 → 走行 → `G` 到着 → 停車中キー操作 → `G` 再出発、スキップ、seed 決定論 120 秒 ×2）。
- **エッジハーネス**: `ALL EDGE CHECKS PASSED`（7 シナリオ）。
- **音響ハーネス**: `ALL AUDIO CHECKS PASSED`。
- **M1 再現プローブ**: `?seed=12345`、スキップ後に `G` で到着させ、`arriving` / `stopped` 中に対向車を 24 回連続 spawn。
  観測フェーズは `arriving` / `stopped`、`traffic` 発話は 0 件（到着行以外の自動発話も 0 件）で通過。
  同プローブの sanity として `driving` 中に時間ギャップを作って対向車を通過させた場合は `traffic` が 1 件発話し、
  ゲートが driving まで閉じていないことも確認。
- **T1 再現プローブ**: 起動直後 16 秒および再出発後 16 秒の窓で、引き継ぎ 8 秒後の強制 `accel` 発話が 0 件であることを確認。
- **HUD ボタンプローブ**: モック DOM で `#tripbtn` のラベル・`disabled`・クリックハンドラを確認。
  `始動中`（無効）→ `到着`（有効）→ `減速中`（無効）→ `再出発`（有効）→ `再始動中`（無効）と遷移し、
  クリックで `driving` → `arriving` → `stopped` → `starting` が `G` キーと同じ順に進むことを確認。

## 追加改修：長押しでHUDトグル（2027-01-01）
- キャンバスを長押し（600ms、移動10px以内、単一タッチ）で #hud の hide をトグル（Hキーと同一）。再長押しで再表示。
- 短タップ（280ms以内）は従来どおりカメラ切替のみ。長押し成立後の指離しではカメラ切替を発火しない。マルチタッチ・大きな移動でキャンセル。
- 判定はフレームループ内の checkLongPress で実施。#tripbtn 上の操作では発火しない（伝播停止済み）。
- 備考：実装は ds-coder が完了し、回帰プローブ（tripbtn/T1/M1）通過後に無料枠上限でセッションが終了したため、CHANGELOG追記と最終照合は はつね が実施（全js構文チェックOK、該当コードの目視確認済み）。実機（スマホ）での長押し確認は2027-01-01に本人が実施し、HUD表示/非表示・カメラ切替とも想定どおりの動作を確認済み。
