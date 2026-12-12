// Review report and triage HTML.
import { createHash } from "node:crypto";
import { CATEGORY_HEADER, findingId, stripNarration } from "../post/render.ts";
import { dashboardTokensCss } from "../dashboard/index.ts";
import type { Review } from "../lib/types.ts";
import { buildReportModel, type Priority, type ReportItem as Item, type ReportMeta as Meta, type ReportModel } from "./model.ts";

const tokensCss = dashboardTokensCss;
/** Apply stored theme before first paint; bind the toggle after DOM is ready. */
export const THEME_SCRIPT = "(function(){var K='flux-theme';function get(){try{return localStorage.getItem(K)}catch(e){return null}}function apply(t){var h=document.documentElement;if(t==='light'||t==='dark')h.setAttribute('data-theme',t);else h.removeAttribute('data-theme')}apply(get());function now(){var t=document.documentElement.getAttribute('data-theme');return t==='light'||t==='dark'?t:(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light')}function sync(b){var d=now()==='dark';b.setAttribute('aria-pressed',d?'true':'false');b.setAttribute('aria-label',d?'Switch to light theme':'Switch to dark theme')}function bind(){var b=document.getElementById('theme');if(!b)return;sync(b);b.addEventListener('click',function(){var t=now()==='dark'?'light':'dark';try{localStorage.setItem(K,t)}catch(e){}apply(t);sync(b)})}if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',bind);else bind()})();";
export const THEME_SCRIPT_CSP = `'sha256-${createHash("sha256").update(THEME_SCRIPT).digest("base64")}'`;
// Same token values as dashboardCss, applied when the user overrides prefers-color-scheme.
const themeCss = `
html[data-theme=light]{color-scheme:light;--bg:#f5f6f8;--surface:#fff;--surface-2:#f0f2f5;--border:#e1e4e9;--border-strong:#cfd4dc;--fg:#15181d;--muted:#5b6370;--faint:#8b929d;--accent:#2f5bd3;--accent-weak:#dfe7fb;--done:#9fb3e6;--track:#e6e9ee;--ok:#17733f;--ok-bg:#e3f3e8;--err:#b9302a;--err-bg:#fbe8e6;--warn:#8f5600;--warn-bg:#fcf0d9;--info:#2f5bd3;--info-bg:#e6edfc;--neutral:#4f5764;--neutral-bg:#eceff3;--sh-skip:#6b7280;--sh-compact:#0b7a84;--sh-focused:#6d45c4;--sh-full:#b0540a}
html[data-theme=dark]{color-scheme:dark;--bg:#0e1014;--surface:#161920;--surface-2:#1c2028;--border:#262b34;--border-strong:#353b47;--fg:#e6e8ec;--muted:#9aa2ae;--faint:#6c7480;--accent:#7ea2ff;--accent-weak:#1d2a4a;--done:#3e5591;--track:#262b34;--ok:#5cc985;--ok-bg:#12271b;--err:#ff8078;--err-bg:#331715;--warn:#e6a94f;--warn-bg:#2d2110;--info:#7ea2ff;--info-bg:#18223b;--neutral:#aab1bc;--neutral-bg:#232831;--sh-skip:#9aa2ae;--sh-compact:#45c3cc;--sh-focused:#ad92ff;--sh-full:#f0a35a}
.top__tools{display:flex;align-items:center;gap:10px;align-self:center}
.theme{flex:none;inline-size:40px;block-size:40px;padding:0;border:1px solid var(--border-strong);border-radius:8px;background:var(--surface);color:var(--fg);cursor:pointer;display:grid;place-items:center}
.theme:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.theme__mark{display:block;inline-size:12px;block-size:12px;border-radius:50%;background:currentColor;box-shadow:5px -3px 0 -1px var(--surface),5px -3px 0 currentColor}
.theme[aria-pressed=true] .theme__mark{box-shadow:none}
`;

// ── Report additions: existing tokens only; no new colour, radius or type step ──
const reportCss = `
.wrap--doc{max-width:980px}
html{scroll-padding-top:60px}
.head{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:14px 16px;margin-bottom:14px}
.head__line{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;min-width:0}
.head__title{margin:8px 0 0;font-size:17px;font-weight:600;line-height:1.3;overflow-wrap:anywhere}
.head__meta{display:flex;flex-wrap:wrap;gap:4px 16px;margin:10px 0 0;padding:0;list-style:none;color:var(--muted);font-size:12.5px}
.head__meta b{color:var(--fg);font-weight:600}

.verdict{margin-bottom:22px}
.verdict__line{margin:0 0 12px;padding:10px 12px;border-radius:8px;border:1px solid;font-size:14px;line-height:1.45}
.verdict__line b{font-weight:700}
.verdict--p0,.verdict--p1{background:var(--err-bg);color:var(--err);border-color:color-mix(in srgb,var(--err) 30%,transparent)}
.verdict--p2{background:var(--warn-bg);color:var(--warn);border-color:color-mix(in srgb,var(--warn) 30%,transparent)}
.verdict--p3,.verdict--none{background:var(--ok-bg);color:var(--ok);border-color:color-mix(in srgb,var(--ok) 30%,transparent)}
.verdict .stats{margin-bottom:0}
a.stat:hover{text-decoration:none;border-color:var(--border-strong)}
.stat--p0 .stat__n,.stat--p1 .stat__n{color:var(--err)}
.stat--p2 .stat__n{color:var(--warn)}
.stat--p3 .stat__n{color:var(--info)}
.stat.stat--zero .stat__n{color:var(--faint)}

.nav{position:sticky;top:0;z-index:5;display:flex;gap:6px;overflow-x:auto;scrollbar-width:none;margin:0 -24px 18px;padding:8px 24px;background:var(--bg);border-bottom:1px solid var(--border)}
.nav::-webkit-scrollbar{display:none}
.nav a{display:inline-flex;align-items:center;gap:6px;flex:none;height:32px;padding:0 10px;border-radius:999px;border:1px solid var(--border);background:var(--surface);font-size:12.5px;font-weight:600;color:var(--muted);white-space:nowrap}
.nav a:hover{text-decoration:none;border-color:var(--border-strong);color:var(--fg)}
.nav .count{padding:2px 6px}

.walk{margin:0;padding:12px 16px 12px 34px;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius)}
.walk li{padding-left:4px;overflow-wrap:anywhere}
.walk li+li{margin-top:6px}
.walk li::marker{color:var(--faint);font:600 12px var(--mono)}

.badge--prio{width:auto;min-width:44px}
.badge--p0{background:var(--err);color:var(--surface)}
.badge--p1{background:var(--err-bg);color:var(--err)}
.badge--p2{background:var(--warn-bg);color:var(--warn)}
.badge--p3{background:var(--info-bg);color:var(--info)}
.dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:currentColor;flex:none}
.chip--ok{color:var(--ok);background:var(--ok-bg);border-color:color-mix(in srgb,var(--ok) 35%,transparent)}
.chip--dashed{border-style:dashed}
.chip__k{color:var(--faint);font-weight:500}
.fid{flex:none;font:600 12.5px/1 var(--mono);color:var(--accent);white-space:nowrap}
.loc{font:12px/1.45 var(--mono);color:var(--muted);overflow-wrap:break-word}
.loc b{color:var(--fg);font-weight:600}
.tail{direction:rtl;text-align:right;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tail>span{direction:ltr;unicode-bidi:isolate}

.irow{display:grid;grid-template-columns:44px 52px minmax(0,1fr) minmax(0,auto);gap:4px 12px;align-items:center;padding:9px 14px}
.irow+.irow{border-top:1px solid var(--border)}
.irow:hover{text-decoration:none;background:var(--surface-2)}
.irow__title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.irow__loc{max-width:260px}
.list__foot{padding:9px 14px;border-top:1px solid var(--border);background:var(--surface-2);color:var(--muted);font-size:12.5px}
.list__foot a,.foot a{color:var(--accent);font-weight:600}

.group{margin-bottom:28px}
.cards{display:grid;gap:10px}
.finding{--p:var(--info);background:var(--surface);border:1px solid var(--border);border-left:3px solid var(--p);border-radius:var(--radius);padding:14px 16px 14px 15px;min-width:0}
.finding--p0,.finding--p1{--p:var(--err)}
.finding--p2{--p:var(--warn)}
.finding__head{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.finding__title{margin:8px 0 2px;font-size:15px;font-weight:600;line-height:1.35;overflow-wrap:anywhere}
.sec{margin-top:10px}
.sec__k{display:block;margin-bottom:2px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--faint)}
.sec p{margin:0;overflow-wrap:anywhere}
.sec--fix{padding:8px 10px;border-radius:8px;background:var(--surface-2)}
.sec code,.mrow code,.drow code{overflow-wrap:anywhere}
.more{margin-top:10px}
.more>summary,.fold>summary{display:inline-flex;align-items:center;gap:6px;min-height:32px;color:var(--accent);font-size:12.5px;font-weight:600;cursor:pointer;list-style:none}
.more>summary::-webkit-details-marker,.fold>summary::-webkit-details-marker,.drawer>summary::-webkit-details-marker,.mrow>summary::-webkit-details-marker{display:none}
.more>summary::before,.fold>summary::before,.drawer>summary .section__title::before{content:"";width:6px;height:6px;border:solid currentColor;border-width:0 1.5px 1.5px 0;transform:rotate(-45deg);transition:transform .15s}
.more[open]>summary::before,.fold[open]>summary::before,.drawer[open]>summary .section__title::before{transform:rotate(45deg)}
.code{margin:6px 0 0;padding:10px 12px;max-height:320px;overflow:auto;background:var(--surface-2);border:1px solid var(--border);border-radius:8px;font:12px/1.5 var(--mono);white-space:pre;tab-size:2}
.more__k{display:block;margin-top:10px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--faint)}
.prompt{margin:4px 0 0;padding:8px 10px;border-left:2px solid var(--border-strong);color:var(--muted);font-size:13px;overflow-wrap:anywhere}
.finding__foot{margin:10px 0 0;color:var(--faint);font-size:12px;overflow-wrap:anywhere}

.drawer{margin-bottom:28px}
.drawer>summary{display:flex;align-items:center;gap:8px;min-height:40px;margin:0 0 6px;cursor:pointer;list-style:none}
.drawer>summary .section__title{display:inline-flex;align-items:center;gap:10px}
.drawer>summary:hover .section__title{color:var(--fg)}
.drawer__hint{margin:0 0 10px;color:var(--muted);font-size:12.5px}

.mrow+.mrow,li+li>.mrow{border-top:1px solid var(--border)}
.mrow>summary{display:grid;grid-template-columns:44px minmax(0,1fr) minmax(0,auto);gap:2px 12px;align-items:center;min-height:40px;padding:8px 14px;cursor:pointer;list-style:none}
.mrow>summary:hover{background:var(--surface-2)}
.mrow__title{min-width:0;overflow-wrap:anywhere}
.mrow__loc{max-width:280px}
.mrow__body{padding:2px 14px 12px 70px}
.mrow__chips{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:6px}

.lrow,.drow{display:grid;gap:2px 12px;align-items:baseline;padding:8px 14px;font-size:13px}
.lrow{grid-template-columns:minmax(0,1fr) 90px 110px}
.lrow+.lrow,.drow+.drow{border-top:1px solid var(--border)}
.lrow--head{padding-top:7px;padding-bottom:7px;background:var(--surface-2);color:var(--faint);font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em}
.lrow__n{text-align:right;font-variant-numeric:tabular-nums}
.lrow--skip{color:var(--muted)}
.lrow__why{grid-column:1 / -1;color:var(--faint);font-size:12px}
.drow{grid-template-columns:minmax(0,1fr) auto}
.drow__title{overflow-wrap:anywhere}
.drow__why{grid-column:1 / -1;color:var(--muted);font-size:12.5px;overflow-wrap:anywhere}
.drow__lane{color:var(--faint);font-size:12px;white-space:nowrap}
.dsub{margin:14px 0 6px;font-size:12px;font-weight:700;color:var(--muted)}

.foot{margin-top:32px;padding-top:14px;border-top:1px solid var(--border);color:var(--faint);font-size:12px;overflow-wrap:anywhere}

@media (hover:hover) and (pointer:fine){.nav a,.irow,.mrow>summary{transition:background-color .12s,border-color .12s}}
@media (max-width:640px){
  html{scroll-padding-top:64px}
  .nav{margin:0 -12px 14px;padding:8px 12px}
  .nav a{height:40px;padding:0 12px}
  .head{padding:12px}
  .head__title{font-size:16px}
  .finding{padding:12px 12px 12px 11px}
  .finding__head .fid{display:inline-flex;align-items:center;min-height:40px;margin:-9px 0;padding-right:4px}
  .list__foot a,.foot a{display:inline-flex;align-items:center;min-height:40px}
  .irow{grid-template-columns:44px auto minmax(0,1fr);grid-template-areas:"id prio loc" "title title title";min-height:44px;padding:9px 12px}
  .irow__id{grid-area:id}.irow__prio{grid-area:prio}.irow__loc{grid-area:loc;max-width:none}
  .irow__title{grid-area:title;white-space:normal;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
  .mrow>summary{grid-template-columns:44px minmax(0,1fr);grid-template-areas:"id loc" "title title";padding:8px 12px}
  .mrow__id{grid-area:id}.mrow__loc{grid-area:loc;max-width:none}.mrow__title{grid-area:title}
  .mrow__body{padding:2px 12px 12px}
  .lrow{grid-template-columns:minmax(0,1fr) 64px 84px;padding:8px 12px}
  .drow{padding:8px 12px}
  .more>summary,.fold>summary{min-height:40px}
}
`;

// ── Triage additions ──
const triageCss = `
html:has(.tri),html:has(.tri) body{height:100%;overflow:hidden}
kbd{display:inline-grid;place-items:center;min-width:18px;height:18px;padding:0 4px;border:1px solid var(--border-strong);border-bottom-width:2px;border-radius:4px;background:var(--surface-2);color:var(--muted);font:600 11px/1 var(--mono)}
.tri{height:100vh;height:100dvh;display:grid;grid-template-columns:340px minmax(0,1fr);grid-template-rows:auto minmax(0,1fr);grid-template-areas:"top top" "rail stage";min-width:0}
.tri .btn{width:auto}
.btn--ghost{background:var(--surface);color:var(--accent);border:1px solid var(--border-strong)}
.btn--ghost:hover{border-color:var(--accent)}
.btn--sm{height:26px;padding:0 8px;font-size:12px}
.btn:disabled{background:var(--neutral-bg);color:var(--faint);border-color:transparent;cursor:not-allowed}

.tri__top{grid-area:top;display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px;padding:10px 16px;background:var(--surface);border-bottom:1px solid var(--border);min-width:0}
.tri__brand{display:flex;align-items:baseline;gap:8px;flex:none}
.tri__brand h1{margin:0;font-size:16px;font-weight:700;letter-spacing:-.01em}
.tri__what{display:flex;align-items:center;gap:8px;flex:1 1 260px;min-width:0}
.tri__title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13.5px;font-weight:600}
.tri__prog{display:flex;align-items:center;gap:10px;flex:none;font-size:13px;color:var(--muted)}
.tri__prog b{font:700 15px/1 var(--mono);color:var(--fg)}
.bar__track{position:relative;width:110px;height:6px;border-radius:3px;background:var(--track);overflow:hidden}
.bar__fill{position:absolute;inset:0 auto 0 0;background:var(--accent);border-radius:3px;transition:width .2s}
.tri__tools{display:flex;align-items:center;gap:8px;flex:none}
.tri__tools .btn{height:36px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tri__what .pr{flex:none;margin-left:4px;font-size:12.5px}
.tri__what .repo{flex:0 1 auto;min-width:0}
.tri__what .tri__title{flex:1 1 0;min-width:72px}
.export-panel{position:fixed;inset:0;z-index:40;display:grid;place-items:center;padding:16px;background:color-mix(in srgb,var(--bg) 75%,transparent);backdrop-filter:blur(2px)}
.export-panel[hidden]{display:none}
.export-dialog{width:min(680px,100%);max-height:85vh;display:flex;flex-direction:column;gap:12px;padding:18px;background:var(--surface);border:1px solid var(--border-strong);border-radius:var(--radius);box-shadow:0 16px 40px rgba(0,0,0,.22)}
.export-dialog__head{display:flex;align-items:center;justify-content:space-between;gap:12px}
.export-dialog__head h2{margin:0;font-size:16px;font-weight:700}
.export-dialog__hint{margin:0;color:var(--muted);font-size:13px}
.export-json{width:100%;min-height:220px;max-height:50vh;padding:10px 12px;border:1px solid var(--border-strong);border-radius:8px;background:var(--surface-2);color:var(--fg);font:12.5px/1.5 var(--mono);resize:vertical}
.export-dialog__actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.export-dialog__msg{margin:0 0 0 auto;font-size:12.5px;color:var(--ok);font-weight:600}

.rail{grid-area:rail;min-height:0;overflow:auto;background:var(--surface);border-right:1px solid var(--border);padding:4px 0 8px;overscroll-behavior:contain}
.rail__h{display:flex;align-items:center;gap:8px;min-height:38px;padding:8px 12px 4px}
.rail__h .btn{margin-left:auto}
.rail__list{margin:0;padding:0;list-style:none}
.rail__minor{border-top:1px solid var(--border);margin-top:6px}
.rail__minor>summary{cursor:pointer;list-style:none}
.rail__minor>summary::-webkit-details-marker{display:none}
.rail__minor>summary::after{content:"";width:6px;height:6px;margin-left:auto;border:solid var(--muted);border-width:0 1.5px 1.5px 0;transform:rotate(-45deg);transition:transform .15s}
.rail__minor[open]>summary::after{transform:rotate(45deg)}
.rail__keys{margin:10px 12px 0;padding-top:10px;border-top:1px solid var(--border);color:var(--faint);font-size:12px;line-height:2}
.ri{display:grid;grid-template-columns:36px 20px minmax(0,1fr) 60px;gap:6px;align-items:center;width:100%;min-height:36px;padding:5px 10px 5px 9px;border:0;border-left:3px solid transparent;background:none;color:var(--fg);font:inherit;font-size:12.5px;line-height:1.3;text-align:left;cursor:pointer}
.ri:hover{background:var(--surface-2)}
.ri[aria-current=true]{background:var(--accent-weak);border-left-color:var(--accent)}
.ri .fid{font-size:12px}
.ri__p{font:700 11.5px/1 var(--mono)}
.ri__p--p0,.ri__p--p1{color:var(--err)}.ri__p--p2{color:var(--warn)}.ri__p--p3{color:var(--info)}
.ri__t{min-width:0;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow-wrap:anywhere}
.ri--all{grid-template-columns:minmax(0,1fr) 60px}
.ri--sub{grid-template-columns:36px minmax(0,1fr);color:var(--muted)}
.st{justify-self:end;display:inline-flex;align-items:center;height:20px;padding:0 7px;border-radius:999px;border:1px solid transparent;font-size:11.5px;font-weight:700;white-space:nowrap}
.st--none{color:var(--faint);border-style:dashed;border-color:var(--border-strong)}
.st--fix{color:var(--ok);background:var(--ok-bg)}
.st--skip{color:var(--neutral);background:var(--neutral-bg)}
.st--discuss{color:var(--warn);background:var(--warn-bg)}
.st--need{color:var(--warn);border-style:dashed;border-color:var(--warn)}
.ri.is-invalid .st{color:var(--err);border:1px solid var(--err);background:var(--err-bg)}

.jump{grid-area:jump;display:none}
.nbtn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:32px;min-width:32px;padding:0 8px;border:1px solid var(--border-strong);border-radius:6px;background:var(--surface);color:var(--fg);font:inherit;font-size:16px;line-height:1;cursor:pointer}
.nbtn:hover{border-color:var(--accent)}
.nbtn:disabled{color:var(--faint);border-color:var(--border);cursor:default}

.stage{grid-area:stage;min-height:0;overflow:auto;padding:20px 24px calc(32px + env(safe-area-inset-bottom));overscroll-behavior:contain;container-type:inline-size}
.stage>.finding,.stage>.empty{max-width:780px;margin:0 auto}
.stage>.finding{padding:18px 20px 16px 19px}
.stage .finding__title{margin:12px 0 6px;font-size:22px;font-weight:650;line-height:1.3;letter-spacing:-.01em;text-wrap:pretty}
.finding.is-invalid{outline:2px solid var(--err);outline-offset:2px}
.pick{display:none;margin-left:auto}
.finding[data-state=fix] .pick--fix,.finding[data-state=skip] .pick--skip,.finding[data-state=discuss] .pick--discuss{display:inline-flex}
.chip--warn{color:var(--warn);background:var(--warn-bg);border-color:color-mix(in srgb,var(--warn) 35%,transparent)}
.finding[data-state=skip] .finding__title,.finding[data-state=skip] .sec{opacity:.6}
.minorpick__text{margin:0 0 12px;color:var(--muted);font-size:13px}

/* position:relative contains the visually hidden legend and radios. Without it their containing block is the initial
   one: they escape .stage's scroller, stretch the root's scrollable overflow by the card's height (thousands of px on
   the minor page), and focusing a radio scrolls the overflow:hidden root, pushing the whole 100dvh .tri off screen. */
.decide{position:relative;display:grid;grid-template-columns:minmax(240px,320px) minmax(0,1fr);gap:8px 14px;align-items:end;margin:18px 0 0;padding:16px 0 0;border:0;border-top:1px solid var(--border);min-width:0}
.decide legend{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.decide__hint{margin:0;align-self:center;color:var(--muted);font-size:12.5px}
.seg{display:grid;grid-template-columns:repeat(var(--n,3),minmax(0,1fr));border:1px solid var(--border-strong);border-radius:8px;overflow:hidden;background:var(--surface)}
.seg--2{--n:2}
.seg input{position:absolute;opacity:0;width:1px;height:1px;margin:0}
.seg label{display:flex;align-items:center;justify-content:center;gap:7px;min-height:40px;padding:0 8px;font-size:13px;font-weight:600;color:var(--muted);cursor:pointer;user-select:none;-webkit-tap-highlight-color:transparent;text-align:center}
.seg label+input+label{border-left:1px solid var(--border-strong)}
.seg input[value=fix]:checked+label{background:var(--ok-bg);color:var(--ok)}
.seg input[value=skip]:checked+label{background:var(--neutral-bg);color:var(--neutral)}
.seg input[value=discuss]:checked+label{background:var(--warn-bg);color:var(--warn)}
.seg input:checked+label kbd{background:transparent;border-color:currentColor;color:inherit}
.seg input:focus-visible+label{outline:2px solid var(--accent);outline-offset:-2px}
@media (hover:hover) and (pointer:fine){.seg input:not(:checked)+label:hover{background:var(--surface-2);color:var(--fg)}}
.note{display:grid;grid-template-columns:minmax(0,1fr);gap:3px;min-width:0}
.note__label{font-size:12px;font-weight:600;color:var(--muted)}
.note__req{font-weight:500;color:var(--faint)}
.note textarea{width:100%;min-height:40px;max-height:120px;padding:9px 10px;border:1px solid var(--border-strong);border-radius:6px;background:var(--surface-2);color:var(--fg);font:13.5px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;resize:vertical;field-sizing:content}
.decide:has(input[value=discuss]:checked) .note__req{color:var(--warn);font-weight:600}
.decide:has(input[value=discuss]:checked) textarea:placeholder-shown{border-color:var(--warn)}
.act{display:flex;align-items:center;gap:8px 16px;margin-top:12px;min-width:0}
.act__nav{display:flex;align-items:center;gap:8px;flex:none;margin-left:auto}
.act__pos{min-width:64px;text-align:center;font:600 12.5px/1 var(--mono);color:var(--muted)}
.bar__msg{flex:1 1 0;min-width:0;margin:0;font-size:12.5px;line-height:1.45;color:var(--muted);min-height:1.45em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bar__msg--err{color:var(--err);font-weight:600}
.bar__msg--ok{color:var(--ok);font-weight:600}
@container (max-width:600px){
  .decide{grid-template-columns:minmax(0,1fr);align-items:stretch}
  .bar__msg{white-space:normal}
}

/* Theme toggle: sun/moon icon, driven by THEME_SCRIPT's aria-pressed. */
.tri__top>.theme{inline-size:36px;block-size:36px;border-color:var(--border)}
.tri__top>.theme:hover{background:var(--surface-2);border-color:var(--border-strong)}
.theme svg{display:block;width:16px;height:16px;pointer-events:none}
.theme .theme__sun,.theme[aria-pressed=true] .theme__moon{display:none}
.theme[aria-pressed=true] .theme__sun{display:block}

@media (max-width:760px){
  .tri{grid-template-columns:minmax(0,1fr);grid-template-rows:auto auto minmax(0,1fr);grid-template-areas:"top" "jump" "stage"}
  .rail{display:none}
  .tri__top{gap:6px 10px;padding:8px 12px}
  .tri__brand{order:1}
  .tri__prog{order:2;margin-left:auto}
  .tri__top>.theme{order:3;inline-size:40px;block-size:40px}
  .tri__what{order:4;flex-basis:100%}
  .tri__tools{order:5;flex:1 1 100%}
  .tri__tools .btn{flex:1 1 0;min-width:0;height:40px;padding:0 8px;font-size:12.5px}
  #bar-minor{display:none}
  .bar__track{width:40px}
  .jump{display:flex;gap:6px;padding:6px 12px;background:var(--bg);border-bottom:1px solid var(--border)}
  .jump select{flex:1 1 0;width:0;min-width:0;height:40px;padding:0 8px;border:1px solid var(--border-strong);border-radius:6px;background:var(--surface);color:var(--fg);font:inherit;font-size:16px}
  .jump .nbtn{height:40px;min-width:44px}
  .stage{padding:12px 12px calc(20px + env(safe-area-inset-bottom))}
  .stage>.finding{padding:14px 14px 14px 13px}
  .stage .finding__title{margin-top:10px;font-size:19px;line-height:1.3}
  .act .nbtn{height:40px;min-width:44px}
  .seg label{min-height:44px}
  .seg kbd{display:none}
  .note__label{display:none}
  .note textarea{font-size:16px;max-height:96px}
}
`;

// ── Helpers ──
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const md = (s: string) => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
const PRIOS: Priority[] = ["P0", "P1", "P2", "P3"];
const ATTENTION: Priority[] = ["P0", "P1", "P2"];
/** Lane passes `tests#2`… collapse to their lane `tests`. */
const baseLane = (id: string) => id.split("#")[0]!;
const badge = (p: Priority) => `<span class="badge badge--prio badge--${p.toLowerCase()}"><i class="dot" aria-hidden="true"></i>${p}</span>`;
const locPlain = (f: { file: string; line?: number | null }) => esc(f.file + (f.line == null ? "" : `:${f.line}`));
/** Path shown by its tail when space runs out: `…stores/landers.ts:103`. */
const locTail = (f: { file: string; line: number | null }, cls: string) => `<span class="loc tail ${cls}" title="${locPlain(f)}"><span>${locPlain(f)}</span></span>`;
type Dropped = Review["dropped"][number];



function loc(f: { file: string; line: number | null }) {
  const cut = f.file.lastIndexOf("/") + 1;
  return `<span class="loc">${esc(f.file.slice(0, cut)).replaceAll("/", "/<wbr>")}<b>${esc(f.file.slice(cut))}</b>${f.line == null ? "" : `:${f.line}`}</span>`;
}

function chips(f: Item) {
  const verifier = f.verifier === "confirmed" ? `<span class="chip chip--ok" title="An independent verifier re-checked this finding against the code">Verified</span>`
    : f.verifier === "refuted" ? `<span class="chip chip--err">Refuted</span>`
    : f.verifier === "not_run" ? `<span class="chip chip--dashed" title="No verifier ran on this finding">Not verified</span>` : "";
  const category = (CATEGORY_HEADER as Record<string, string>)[f.category]?.replace(/^\S+\s/, "") ?? f.category;
  return `<span class="chip">${esc(category)}</span>${f.effort ? `<span class="chip"><span class="chip__k">effort</span>${f.effort}</span>` : ""}${verifier}`;
}

/** Problem / Trigger / Fix as on the GitHub comment, then evidence + agent prompt collapsed, then the lanes that found it. */
function detail(f: Item) {
  const body = stripNarration(f.body);
  const t = body.match(/\bTrigger:\s*([\s\S]+)$/i);
  const problem = t?.index != null ? body.slice(0, t.index).trim() : body.trim();
  const trigger = t?.[1]?.trim();
  const fix = stripNarration(f.fix);
  const lanes = [...new Set(f.lanes.map(baseLane))];
  return (problem ? `<div class="sec"><span class="sec__k">Problem</span><p>${md(problem)}</p></div>` : "")
    + (trigger ? `<div class="sec"><span class="sec__k">Trigger</span><p>${md(trigger)}</p></div>` : "")
    + (fix ? `<div class="sec sec--fix"><span class="sec__k">Fix</span><p>${md(fix)}</p></div>` : "")
    + (f.evidence || f.agent_prompt ? `<details class="more"><summary>Evidence${f.agent_prompt ? " and agent prompt" : ""}</summary>`
      + (f.evidence ? `<pre class="code"><code>${esc(f.evidence)}</code></pre>` : "")
      + (f.agent_prompt ? `<span class="more__k">Agent prompt</span><p class="prompt">${md(f.agent_prompt)}</p>` : "")
      + `</details>` : "")
    + `<p class="finding__foot">Found by ${esc(lanes.join(", "))}${f.lanes.length > 1 ? ` · ${f.lanes.length} lane passes agreed` : ""}</p>`;
}

/** One card. Report: read-only. Triage: the same card plus decision chips driven by `data-state`; `after` appends the decision controls. `fold` puts Problem/Fix behind a disclosure. */
function card(f: Item, opts: { triage?: boolean; fold?: boolean; hidden?: boolean; after?: string } = {}) {
  const picks = opts.triage ? `<span class="chip chip--ok pick pick--fix">Fix</span><span class="chip pick pick--skip">Skip</span><span class="chip chip--warn pick pick--discuss">Discuss</span>` : "";
  const head = `<header class="finding__head"><a class="fid" href="#${f.id}">${f.id}</a>${badge(f.priority)}${chips(f)}${picks}</header><h3 class="finding__title">${md(f.title)}</h3>${loc(f)}`;
  const body = opts.fold ? `<details class="fold"><summary>Problem and fix</summary>${detail(f)}</details>` : detail(f);
  return `<article class="finding finding--${f.priority.toLowerCase()}" id="${f.id}"${opts.hidden ? " hidden" : ""}>${head}${body}${opts.after ?? ""}</article>`;
}

/** Triage decision for one finding; sits at the bottom of its card. */
function decision(f: Item) {
  return `<fieldset class="decide" id="dec-${f.id}" data-id="${f.id}"><legend>Decision for ${f.id}</legend><div class="seg">`
    + (["fix", "skip", "discuss"] as const).map((v, i) => `<input type="radio" name="d-${f.id}" id="d-${f.id}-${v}" value="${v}"><label for="d-${f.id}-${v}"><kbd>${i + 1}</kbd>${v[0]!.toUpperCase() + v.slice(1)}</label>`).join("")
    + `</div><label class="note"><span class="note__label">Note <span class="note__req">optional · required for Discuss</span></span><textarea name="n-${f.id}" rows="1" placeholder="Adjust the fix, say why to skip, or push back"></textarea></label></fieldset>`;
}

function railItem(f: Item) {
  const t = esc(f.title.replace(/`/g, ""));
  return `<li><button type="button" class="ri" data-go="${f.id}" title="${t}"><span class="fid">${f.id}</span><span class="ri__p ri__p--${f.priority.toLowerCase()}">${f.priority}</span><span class="ri__t">${t}</span><span class="st st--none" data-st>—</span></button></li>`;
}

function minorRow(f: Item) {
  return `<li><details class="mrow" id="${f.id}"><summary><span class="fid mrow__id">${f.id}</span><span class="mrow__title">${md(f.title)}</span>${locTail(f, "mrow__loc")}</summary>`
    + `<div class="mrow__body"><div class="mrow__chips">${chips(f)}</div>${detail(f)}</div></details></li>`;
}

function header(meta: Meta, sub: string) {
  const [owner, name] = meta.repository.split("/");
  const pr = meta.kind === "pre_pr" ? `<span class="chip chip--prepr">pre-PR</span>` : `<span class="pr">#${meta.pull_request}</span>`;
  const done = new Date(meta.completed_at).toISOString().replace("T", " ").slice(0, 16) + " UTC";
  return `<header class="top"><div class="top__brand"><h1>open-review-bot</h1><span class="top__sub">${sub}</span></div>`
    + `<div class="top__tools"><button type="button" class="theme" id="theme" aria-label="Switch theme"><span class="theme__mark" aria-hidden="true"></span></button>`
    + `<p class="top__updated">Completed <time datetime="${esc(meta.completed_at)}">${done}</time></p></div></header>`
    + `<section class="head" aria-label="Review"><div class="head__line"><span class="repo"><span class="repo__owner">${esc(owner!)}/</span>${esc(name!)}</span>${pr}</div>`
    + (meta.title ? `<h2 class="head__title">${esc(meta.title)}</h2>` : "")
    + `<ul class="head__meta"><li>head <span class="sha">${meta.head_sha.slice(0, 7)}</span>${meta.base_sha ? ` · base <span class="sha">${meta.base_sha.slice(0, 7)}</span>` : ""}</li>`
    + `<li>requested by <b>${esc(meta.requested_by)}</b></li></ul></section>`;
}

function verdict(m: ReportModel) {
  const { counts, attention, minor } = m;
  const top = PRIOS.find(p => counts[p] > 0) ?? "none";
  const parts = ATTENTION.filter(p => counts[p]).map(p => `${counts[p]} ${p}`);
  const line = attention.length
    ? `<b>${attention.length} ${attention.length === 1 ? "finding needs" : "findings need"} attention</b> (${parts.join(", ")})${minor.length ? ` · ${minor.length} minor` : ""}.${counts.P0 + counts.P1 ? ` Start with ${counts.P0 ? "P0" : "P1"}.` : ""}`
    : minor.length ? `<b>Nothing needs attention.</b> ${minor.length} minor ${minor.length === 1 ? "finding" : "findings"}, safe to fix in one pass.` : `<b>No findings.</b>`;
  const stats = PRIOS.map(p => {
    const inner = `<span class="stat__n">${counts[p]}</span><span class="stat__label">${p}</span><span class="stat__hint">${p === "P3" ? "minor" : "needs attention"}</span>`;
    return counts[p] ? `<a class="stat stat--${p.toLowerCase()}" href="#${p === "P3" ? "minor" : p.toLowerCase()}">${inner}</a>` : `<div class="stat stat--zero">${inner}</div>`;
  });
  return `<section class="verdict" id="summary" aria-label="Summary"><p class="verdict__line verdict--${top.toLowerCase()}" role="status">${line}</p><div class="stats">${stats.join("")}</div></section>`;
}

function nav(m: ReportModel, r: Review) {
  const links = [`<a href="#summary">Summary</a>`];
  for (const p of ATTENTION) if (m.counts[p]) links.push(`<a href="#${p.toLowerCase()}">${badge(p)}<span class="count">${m.counts[p]}</span></a>`);
  if (m.minor.length) links.push(`<a href="#minor">Minor <span class="count">${m.minor.length}</span></a>`);
  links.push(`<a href="#lanes">Lanes</a>`);
  if (r.dropped.length) links.push(`<a href="#dropped">Dropped <span class="count">${r.dropped.length}</span></a>`);
  return `<nav class="nav" aria-label="Sections">${links.join("")}</nav>`;
}

/** Report only: P2 cards fold to head + title + location when more than this many findings need attention. P0/P1 never fold. */
const FOLD_OVER = 20;

function attentionGroups(m: ReportModel) {
  if (!m.attention.length) return m.minor.length ? `<section class="group" id="attention"><div class="empty"><span class="empty__icon" aria-hidden="true">✓</span><div><p class="empty__title">No findings need attention</p><p class="empty__text">Every finding in this review is minor (P3).</p></div></div></section>` : "";
  return ATTENTION.filter(p => m.counts[p]).map(p => {
    const list = m.attention.filter(f => f.priority === p);
    const fold = p === "P2" && m.attention.length > FOLD_OVER;
    return `<section class="group" id="${p.toLowerCase()}"><div class="section__head"><h2 class="section__title">Priority ${p.slice(1)}</h2><span class="count">${list.length}</span></div><div class="cards">${list.map(f => card(f, { fold })).join("")}</div></section>`;
  }).join("");
}

function index(m: ReportModel) {
  if (!m.attention.length) return "";
  const rows = m.attention.map(f => `<a class="irow" href="#${f.id}"><span class="fid irow__id">${f.id}</span><span class="irow__prio">${badge(f.priority)}</span><span class="irow__title">${esc(f.title.replace(/`/g, ""))}</span>${locTail(f, "irow__loc")}</a>`).join("");
  const foot = m.minor.length ? `<div class="list__foot">Plus ${m.minor.length} minor (P3) findings, collapsed under <a href="#minor">Minor</a>.</div>` : "";
  return `<section class="section"><div class="section__head"><h2 class="section__title">Needs attention</h2><span class="count">${m.attention.length}</span></div><div class="list">${rows}${foot}</div></section>`;
}

function minorDrawer(m: ReportModel) {
  if (!m.minor.length) return "";
  return `<details class="drawer" id="minor"${m.attention.length ? "" : " open"}><summary><h2 class="section__title">Minor · P3</h2><span class="count">${m.minor.length}</span></summary><p class="drawer__hint">Low-risk polish. Never posted inline on GitHub; usually fixed in one batch.</p><ol class="list">${m.minor.map(minorRow).join("")}</ol></details>`;
}

function lanes(r: Review) {
  const ran = new Map<string, { passes: number; raw: number }>();
  const skipped = r.lanes.filter(l => l.status !== "completed");
  for (const l of r.lanes) {
    if (l.status !== "completed") continue;
    const v = ran.get(baseLane(l.id)) ?? { passes: 0, raw: 0 };
    v.passes++; v.raw += l.raw_findings;
    ran.set(baseLane(l.id), v);
  }
  const rows = [...ran].map(([k, v]) => `<div class="lrow"><span>${esc(k)}</span><span class="lrow__n">${v.passes}</span><span class="lrow__n">${v.raw}</span></div>`).join("")
    + skipped.map(l => `<div class="lrow lrow--skip"><span>${esc(l.id)}</span><span class="lrow__n">skipped</span><span class="lrow__n">—</span>${l.reason ? `<span class="lrow__why">${esc(l.reason)}</span>` : ""}</div>`).join("");
  const raw = [...ran.values()].reduce((a, v) => a + v.raw, 0);
  return `<details class="drawer" id="lanes"><summary><h2 class="section__title">Lanes</h2><span class="count">${ran.size} ran</span>${skipped.length ? `<span class="count">${skipped.length} skipped</span>` : ""}</summary><p class="drawer__hint">${raw} raw findings from ${ran.size} lanes were merged and verified into ${r.findings.length}.</p><div class="list"><div class="lrow lrow--head"><span>Lane</span><span class="lrow__n">Passes</span><span class="lrow__n">Raw findings</span></div>${rows}</div></details>`;
}

function dropped(r: Review) {
  if (!r.dropped.length) return "";
  const isDup = (d: Dropped) => /^duplicate of\b/i.test(d.reason);
  const row = (d: Dropped, why: boolean) => `<div class="drow"><span class="drow__title">${md(d.title)}</span><span class="drow__lane">${esc(baseLane(d.lane))}</span><span class="loc">${locPlain(d)}</span>${why ? `<span class="drow__why">${md(d.reason)}</span>` : ""}</div>`;
  const rej = r.dropped.filter(d => !isDup(d));
  const dup = r.dropped.filter(isDup);
  return `<details class="drawer" id="dropped"><summary><h2 class="section__title">Dropped</h2><span class="count">${r.dropped.length}</span></summary><p class="drawer__hint">Claims removed before the report: refuted by a verifier, or merged into a finding above. Kept for audit.</p>`
    + (rej.length ? `<h3 class="dsub">Rejected · ${rej.length}</h3><div class="list">${rej.map(d => row(d, true)).join("")}</div>` : "")
    + (dup.length ? `<h3 class="dsub">Merged as duplicates · ${dup.length}</h3><div class="list">${dup.map(d => row(d, false)).join("")}</div>` : "")
    + `</details>`;
}

/** Page shell, same head as the dashboard's page(): viewport, color-scheme light dark, same-origin referrer, inline CSS. */
function doc(title: string, css: string, body: string, script = "") {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="referrer" content="same-origin"><title>${esc(title)}</title><script>${THEME_SCRIPT}</script><style>${css}</style></head><body>${body}${script}</body></html>`;
}

export function renderReportPage(r: Review, meta: Meta) {
  const m = buildReportModel(r);
  const walk = `<section class="section"><div class="section__head"><h2 class="section__title">What changed</h2></div><ol class="walk">${r.walkthrough.map(w => `<li>${md(w)}</li>`).join("")}</ol></section>`;
  const idScope = m.items.length
    ? `Finding IDs F001–${findingId(m.items.length)} are positions in review <code>${esc(r.job_id)}</code> at <span class="sha">${esc(r.head_sha.slice(0, 7))}</span>, the same numbering as the GitHub comment.`
    : "This review has no findings.";
  const body = `<main class="wrap wrap--doc">${header(meta, "review report")}${nav(m, r)}${verdict(m)}${index(m)}${walk}${attentionGroups(m)}${minorDrawer(m)}${lanes(r)}${dropped(r)}`
    + `<footer class="foot">${idScope} <a href="/">Dashboard</a> · <a href="/reviews/${encodeURIComponent(r.job_id)}/summary.txt">Plain text</a></footer></main>`;
  return doc(`${meta.repository}${meta.pull_request ? ` #${meta.pull_request}` : ""} · open-review-bot report`, tokensCss + themeCss + reportCss, body);
}

// Client script for triage. Template-stable: it reads only #triage-data and the DOM renderTriagePage() produces.
// One page at a time: needs-attention findings in order, then "minor". Keys 1/2/3 decide and advance to the next
// undecided page; Discuss stays and focuses the note (the test-judgment rule for note-requiring choices).
// k / ArrowRight next, j / ArrowLeft previous, as in test-judgment. Keys never fire while typing.
const TRIAGE_JS = String.raw`
(function(){
  var data = JSON.parse(document.getElementById('triage-data').textContent);
  var ids = data.findings.filter(function(f){return !f.minor}).map(function(f){return f.id});
  var byId = {}; data.findings.forEach(function(f){byId[f.id]=f});
  var minorCount = data.findings.length - ids.length;
  var pages = ids.concat(minorCount ? ['minor'] : []);
  var msg = document.getElementById('bar-msg'), submit = document.getElementById('submit'), bulkAll = document.getElementById('bulk-all');
  var stage = document.getElementById('stage'), jump = document.getElementById('jump'), pos = document.getElementById('pos'), act = document.getElementById('act');
  var panel = document.getElementById('export-panel'), exportJson = document.getElementById('export-json'), exportMsg = document.getElementById('export-msg');
  var exportCopy = document.getElementById('export-copy'), exportDownload = document.getElementById('export-download'), exportClose = document.getElementById('export-close');
  var exported = null, cur = null, saveKey = 'open-review-bot-triage:' + data.job_id;
  function picked(name){var el=document.querySelector('input[name="'+name+'"]:checked');return el?el.value:null}
  function note(id){return document.querySelector('textarea[name="n-'+id+'"]').value.trim()}
  // Work survives a reload: every choice and note is saved per review and restored before the first render.
  // Storage can throw (sandboxed iframe, disabled storage); persistence is then simply off.
  function save(){
    var d={}, any=false;
    ids.forEach(function(id){var c=picked('d-'+id), n=document.querySelector('textarea[name="n-'+id+'"]').value;if(c||n){d[id]={c:c,n:n};any=true}});
    var mc=minorCount?picked('minor'):null;
    try{if(any||mc)localStorage.setItem(saveKey,JSON.stringify({d:d,minor:mc}));else localStorage.removeItem(saveKey)}catch(e){}
  }
  function restore(){
    var s=null;
    try{s=JSON.parse(localStorage.getItem(saveKey)||'null')}catch(e){}
    if(!s||typeof s!=='object')return;
    var d=s.d||{};
    ids.forEach(function(id){
      var v=d[id];if(!v)return;
      var r=v.c&&document.getElementById('d-'+id+'-'+v.c);if(r&&r.type==='radio')r.checked=true;
      if(typeof v.n==='string')document.querySelector('textarea[name="n-'+id+'"]').value=v.n;
    });
    var m=minorCount&&s.minor&&document.getElementById('minor-'+s.minor);if(m&&m.type==='radio')m.checked=true;
  }
  function state(){
    var decisions={}, undecided=[], needNote=[];
    ids.forEach(function(id){var c=picked('d-'+id);if(!c){undecided.push(id);return}var n=note(id);if(c==='discuss'&&!n)needNote.push(id);decisions[id]={decision:c,note:n}});
    return {decisions:decisions,undecided:undecided,needNote:needNote,minor:minorCount?picked('minor'):'skip'};
  }
  function problems(s){var p=[];if(s.undecided.length)p.push(s.undecided.length+' undecided');s.needNote.forEach(function(id){p.push(id+' needs a note')});if(!s.minor)p.push('choose Fix or Skip for minor');return p}
  function payload(s){return {job_id:data.job_id,decisions:s.decisions,minor:s.minor}}
  function setMsg(t,kind){msg.textContent=t;msg.title=t;msg.className='bar__msg'+(kind?' bar__msg--'+kind:'')}
  function copyText(text,onDone){
    if(navigator.clipboard&&typeof navigator.clipboard.writeText==='function'){
      navigator.clipboard.writeText(text).then(function(){onDone(true)}).catch(function(){onDone(fallbackCopy())});
      return;
    }
    onDone(fallbackCopy());
  }
  function fallbackCopy(){
    exportJson.focus();
    exportJson.select();
    try{return document.execCommand('copy')}catch(e){return false}
  }
  function choice(p){return p==='minor'?picked('minor'):picked('d-'+p)}
  function status(p){
    var c=choice(p);
    if(!c)return {cls:'none',text:'\u2014'};
    if(p==='minor')return {cls:c,text:c==='fix'?'Fix all':'Skip'};
    if(c==='discuss'&&!note(p))return {cls:'need',text:'Discuss'};
    return {cls:c,text:c.charAt(0).toUpperCase()+c.slice(1)};
  }
  function valid(p){var c=choice(p);return !!c&&!(c==='discuss'&&!note(p))}
  function railFor(p){return document.querySelector('.ri[data-go="'+p+'"]:not([data-row])')}
  function render(){
    var s=state(), done=ids.length-s.undecided.length;
    document.getElementById('bar-done').textContent=done;
    document.getElementById('bar-fill').style.width=(ids.length?done/ids.length*100:100)+'%';
    var mt=document.getElementById('bar-minor'); if(mt) mt.textContent=s.minor==='fix'?'minor: fix all':s.minor==='skip'?'minor: skip':'minor: not chosen';
    bulkAll.textContent=done===0?'Fix all needs-attention ('+ids.length+')':'Fix remaining '+s.undecided.length;
    bulkAll.disabled=s.undecided.length===0;
    pages.forEach(function(p){
      var st=status(p), ri=railFor(p), card=document.getElementById(p), opt=jump.querySelector('option[value="'+p+'"]');
      if(ri){var b=ri.querySelector('[data-st]');b.className='st st--'+st.cls;b.textContent=st.text;b.title=st.cls==='need'?'Discuss needs a note':''}
      if(card){var c=choice(p);if(c)card.setAttribute('data-state',c);else card.removeAttribute('data-state')}
      if(opt)opt.textContent=opt.getAttribute('data-base')+(st.cls==='none'?'':' \u00b7 '+st.text+(st.cls==='need'?' (note?)':''));
    });
    document.querySelectorAll('.is-invalid').forEach(function(el){if(valid(el.getAttribute('data-go')||el.id))el.classList.remove('is-invalid')});
    var i=pages.indexOf(cur);
    pos.textContent=pages.length?(i+1)+' / '+pages.length:'0 / 0';
    document.querySelectorAll('[data-step]').forEach(function(b){var d=+b.getAttribute('data-step');b.disabled=i<0||!pages[i+d]});
    submit.disabled=false;
    var p=problems(s);
    if(exported!==null){
      var same=JSON.stringify(payload(s))===exported;
      submit.textContent=same?'Exported':'Update exported JSON';
      setMsg(same?'Decisions JSON exported. Copy or download from the panel.':'Changed since last export. Export again to update.',same?'ok':'');
      return;
    }
    submit.textContent='Export decisions';
    setMsg(p.length?p.join(' \u00b7 '):'Ready to export.','');
  }
  function go(p){
    if(pages.indexOf(p)<0)return;
    var moved=p!==cur; cur=p;
    pages.forEach(function(q){
      var on=q===p, ri=railFor(q);
      var el=document.getElementById(q);
      el.hidden=!on;
      if(on)el.appendChild(act);
      if(ri){if(on)ri.setAttribute('aria-current','true');else ri.removeAttribute('aria-current')}
    });
    if(moved)stage.scrollTop=0;
    var ri=railFor(p);
    if(ri){var g=ri.closest('details');if(g)g.open=true;ri.scrollIntoView({block:'nearest'})}
    jump.value=p;
    render();
  }
  function step(d){var i=pages.indexOf(cur);if(i>=0&&pages[i+d])go(pages[i+d])}
  function nextUndecided(){
    var i=pages.indexOf(cur);
    for(var k=1;k<=pages.length;k++){var q=pages[(i+k)%pages.length];if(!choice(q))return q}
    return null;
  }
  function advance(){
    var n=nextUndecided();
    if(n)go(n);else render();
  }
  function decided(){
    var c=choice(cur);
    save();
    render();
    if(!c)return;
    if(c==='discuss'){document.querySelector('textarea[name="n-'+cur+'"]').focus();return}
    advance();
  }
  function fill(scope){ids.forEach(function(id){if((!scope||byId[id].priority===scope)&&!picked('d-'+id))document.getElementById('d-'+id+'-fix').checked=true});save();render()}
  document.addEventListener('change',function(e){if(e.target.matches('input[type=radio]'))decided()});
  document.addEventListener('input',function(e){if(e.target.matches('textarea')){save();render()}});
  jump.addEventListener('change',function(){go(jump.value)});
  document.addEventListener('click',function(e){
    var t=e.target.closest('[data-go],[data-step],a[href^="#"]');
    if(!t)return;
    if(t.hasAttribute('data-step')){step(+t.getAttribute('data-step'));return}
    if(t.hasAttribute('data-go')){
      go(t.getAttribute('data-go'));
      var row=t.getAttribute('data-row')&&document.getElementById(t.getAttribute('data-row'));
      if(row){row.open=true;row.scrollIntoView({block:'start'})}
      return;
    }
    var id=t.getAttribute('href').slice(1);
    if(pages.indexOf(id)>=0){e.preventDefault();go(id)}
  });
  document.addEventListener('keydown',function(e){
    if(!panel.hidden&&e.key==='Escape'){panel.hidden=true;e.preventDefault();return}
    var t=e.target, tag=t&&t.tagName;
    if(tag==='TEXTAREA'){
      if(e.key==='Escape'){t.blur();e.preventDefault()}
      else if(e.key==='Enter'&&(e.metaKey||e.ctrlKey)){t.blur();e.preventDefault();if(valid(cur))advance()}
      return;
    }
    if(tag==='SELECT'||(tag==='INPUT'&&t.type!=='radio')||(t&&t.isContentEditable))return;
    if(e.metaKey||e.ctrlKey||e.altKey||e.isComposing)return;
    var k=e.key;
    if(k==='1'||k==='2'||k==='3'){
      var r=cur&&document.getElementById('dec-'+cur).querySelectorAll('input[type=radio]')[+k-1];
      if(!r)return;
      e.preventDefault();r.checked=true;decided();
    }
    else if(k==='k'||k==='K'||k==='ArrowRight'){e.preventDefault();step(1)}
    else if(k==='j'||k==='J'||k==='ArrowLeft'){e.preventDefault();step(-1)}
  });
  bulkAll.addEventListener('click',function(){fill(null)});
  document.querySelectorAll('[data-bulk]').forEach(function(b){b.addEventListener('click',function(){fill(b.getAttribute('data-bulk'))})});
  submit.addEventListener('click',function(){
    var s=state(), p=problems(s);
    if(p.length){
      var bad=s.undecided.concat(s.needNote);
      bad.forEach(function(id){document.getElementById(id).classList.add('is-invalid');railFor(id).classList.add('is-invalid')});
      if(!s.minor){var rm=railFor('minor');if(rm)rm.classList.add('is-invalid')}
      var target=bad.length?bad[0]:'minor';
      go(target);
      var box=document.getElementById('dec-'+target);
      var focus=bad.length&&picked('d-'+bad[0])?box.querySelector('textarea'):box.querySelector('input[type=radio]');
      if(focus)focus.focus({preventScroll:true});
      setMsg(p.join(' \u00b7 '),'err');
      return;
    }
    var body=payload(s), text=JSON.stringify(body,null,2);
    exported=JSON.stringify(body);
    exportJson.value=text;
    exportMsg.textContent='';
    panel.hidden=false;
    render();
    copyText(text,function(ok){if(ok){exportMsg.textContent='Copied to clipboard';setMsg('Decisions JSON copied to clipboard and shown below.','ok')}});
  });
  exportCopy.addEventListener('click',function(){
    copyText(exportJson.value,function(ok){exportMsg.textContent=ok?'Copied to clipboard':'Select and copy the JSON above'});
  });
  exportDownload.addEventListener('click',function(){
    var blob=new Blob([exportJson.value],{type:'application/json'});
    var url=URL.createObjectURL(blob);
    var a=document.createElement('a');
    a.href=url;a.download='triage-'+data.job_id+'.json';
    document.body.appendChild(a);a.click();document.body.removeChild(a);
    setTimeout(function(){URL.revokeObjectURL(url)},1000);
    exportMsg.textContent='Downloaded triage-'+data.job_id+'.json';
  });
  exportClose.addEventListener('click',function(){panel.hidden=true});
  panel.addEventListener('click',function(e){if(e.target===panel)panel.hidden=true});
  restore();
  var start=location.hash.slice(1);
  if(pages.length)go(pages.indexOf(start)>=0?start:pages[0]);else render();
})();
`;

export function renderTriageHtml(r: Review, meta: Meta, _outPath?: string) {
  const m = buildReportModel(r);
  const label = `${meta.repository}${meta.pull_request ? ` #${meta.pull_request}` : " pre-PR"}`;
  const embed = { job_id: r.job_id, label, report_url: meta.report_url, findings: m.items.map(f => ({ id: f.id, priority: f.priority, minor: f.minor, title: f.title.replace(/`/g, "") })) };
  const [owner, name] = meta.repository.split("/");
  const pr = meta.kind === "pre_pr" ? `<span class="chip chip--prepr">pre-PR</span>` : `<span class="pr">#${meta.pull_request}</span>`;
  const first = m.attention[0]?.id ?? (m.minor.length ? "minor" : null);
  const plain = (s: string) => esc(s.replace(/`/g, ""));

  const top = `<header class="tri__top"><div class="tri__brand"><h1>open-review-bot</h1><span class="top__sub">triage</span></div>`
    + `<div class="tri__what"><span class="repo"><span class="repo__owner">${esc(owner!)}/</span>${esc(name!)}</span>${pr}${meta.title ? `<span class="tri__title" title="${esc(meta.title)}">${esc(meta.title)}</span>` : ""}<a class="pr" href="${esc(meta.report_url)}">Full report</a></div>`
    + `<div class="tri__prog"><span><b id="bar-done">0</b> / ${m.attention.length} decided</span><span class="bar__track" aria-hidden="true"><span class="bar__fill" id="bar-fill" style="width:0"></span></span>${m.minor.length ? `<span id="bar-minor">minor: not chosen</span>` : ""}</div>`
    + `<div class="tri__tools"><button type="button" class="btn btn--ghost" id="bulk-all" title="Fills only undecided findings; your choices stay.">Fix all needs-attention</button><button type="button" class="btn" id="submit">Export decisions</button></div>`
    + `<button type="button" class="theme" id="theme" aria-label="Switch theme"><svg class="theme__moon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M13.5 9.5A5.5 5.5 0 0 1 6.5 2.5a5.5 5.5 0 1 0 7 7z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>`
    + `<svg class="theme__sun" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><circle cx="8" cy="8" r="3" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 1.5V3M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.06 1.06M11.54 11.54l1.06 1.06M3.4 12.6l1.06-1.06M11.54 4.46l1.06-1.06" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg></button></header>`;
  const exportPanel = `<div class="export-panel" id="export-panel" role="dialog" aria-modal="true" aria-labelledby="export-title" hidden><div class="export-dialog"><div class="export-dialog__head"><h2 id="export-title">Triage decisions JSON</h2><button type="button" class="btn btn--ghost btn--sm" id="export-close">Close</button></div><p class="export-dialog__hint">Copy or download these decisions as structured JSON.</p><textarea class="export-json" id="export-json" readonly spellcheck="false" aria-label="Triage decisions JSON"></textarea><div class="export-dialog__actions"><button type="button" class="btn" id="export-copy">Copy JSON</button><button type="button" class="btn btn--ghost" id="export-download">Download JSON</button><p class="export-dialog__msg" id="export-msg" role="status"></p></div></div></div>`;

  const groups = ATTENTION.filter(p => m.counts[p]).map(p => `<section><div class="rail__h"><h2 class="section__title">Priority ${p.slice(1)}</h2><span class="count">${m.counts[p]}</span><button type="button" class="btn btn--ghost btn--sm" data-bulk="${p}">Fix all ${p}</button></div><ol class="rail__list">${m.attention.filter(f => f.priority === p).map(railItem).join("")}</ol></section>`).join("");
  const minorRail = m.minor.length ? `<details class="rail__minor"${m.attention.length ? "" : " open"}><summary class="rail__h"><h2 class="section__title">Minor · P3</h2><span class="count">${m.minor.length}</span></summary><ul class="rail__list">`
    + `<li><button type="button" class="ri ri--all" data-go="minor"><span class="ri__t">One choice for all ${m.minor.length}</span><span class="st st--none" data-st>—</span></button></li>`
    + m.minor.map(f => `<li><button type="button" class="ri ri--sub" data-go="minor" data-row="${f.id}" title="${plain(f.title)}"><span class="fid">${f.id}</span><span class="ri__t">${plain(f.title)}</span></button></li>`).join("")
    + `</ul></details>` : "";
  const keys = `<p class="rail__keys"><kbd>1</kbd> Fix · <kbd>2</kbd> Skip · <kbd>3</kbd> Discuss, then on to the next undecided. <kbd>j</kbd> <kbd>k</kbd> or <kbd>←</kbd> <kbd>→</kbd> move without deciding. <kbd>Esc</kbd> leaves the note; <kbd>Ctrl</kbd>+<kbd>Enter</kbd> leaves it and moves on.</p>`;
  const rail = `<nav class="rail" aria-label="Findings">${groups}${minorRail}${keys}</nav>`;

  const opts = m.attention.map(f => `<option value="${f.id}" data-base="${f.id} ${f.priority} · ${plain(f.title)}">${f.id} ${f.priority} · ${plain(f.title)}</option>`).join("");
  const jump = `<div class="jump"><button type="button" class="nbtn" data-step="-1" aria-label="Previous finding">‹</button><select id="jump" aria-label="Go to finding">`
    + (m.attention.length ? `<optgroup label="Needs attention">${opts}</optgroup>` : "")
    + (m.minor.length ? `<optgroup label="Minor"><option value="minor" data-base="All ${m.minor.length} minor (P3)">All ${m.minor.length} minor (P3)</option></optgroup>` : "")
    + `</select><button type="button" class="nbtn" data-step="1" aria-label="Next finding">›</button></div>`;

  // Prev/next, position and the live status line: one block that TRIAGE_JS moves into the shown card, under its decision.
  const act = `<div class="act" id="act"><p class="bar__msg" id="bar-msg" aria-live="polite"></p>`
    + `<div class="act__nav"><button type="button" class="nbtn" data-step="-1" aria-label="Previous finding (j)">‹</button><span class="act__pos" id="pos"></span><button type="button" class="nbtn" data-step="1" aria-label="Next finding (k)">›</button></div></div>`;
  const minorDecision = `<fieldset class="decide" id="dec-minor"><legend>Decision for all minor findings</legend><div class="seg seg--2">`
    + `<input type="radio" name="minor" id="minor-fix" value="fix"><label for="minor-fix"><kbd>1</kbd>Fix all minor</label><input type="radio" name="minor" id="minor-skip" value="skip"><label for="minor-skip"><kbd>2</kbd>Skip minor</label></div>`
    + `<p class="decide__hint">One choice covers all ${m.minor.length} minor findings.</p></fieldset>`;
  const minorCard = m.minor.length ? `<article class="finding finding--p3 minorpick" id="minor"${first === "minor" ? "" : " hidden"}><header class="finding__head">${badge("P3")}<span class="chip chip--ok pick pick--fix">Fix all</span><span class="chip pick pick--skip">Skip</span></header>`
    + `<h3 class="finding__title">${m.minor.length} minor findings</h3><p class="minorpick__text">One choice covers every minor finding. They are low-risk polish; most reviews fix them in one batch.</p><ol class="list">${m.minor.map(minorRow).join("")}</ol>`
    + minorDecision + (first === "minor" ? act : "") + `</article>` : "";
  const stage = `<main class="stage" id="stage">`
    + (first ? "" : `<div class="empty"><span class="empty__icon" aria-hidden="true">✓</span><div><p class="empty__title">No findings</p><p class="empty__text">Nothing to decide in this review.</p></div></div>${act}`)
    + m.attention.map(f => card(f, { triage: true, hidden: f.id !== first, after: decision(f) + (f.id === first ? act : "") })).join("") + minorCard + `</main>`;

  const body = `<div class="tri">${top}${rail}${jump}${stage}</div>${exportPanel}`;
  const script = `<script type="application/json" id="triage-data">${JSON.stringify(embed).replace(/</g, "\\u003c")}</script><script>${TRIAGE_JS}</script>`;
  return doc(`Triage ${label} · open-review-bot`, tokensCss + themeCss + reportCss + triageCss, body, script);
}

export const renderTriagePage = renderTriageHtml;
