// v2.20.0: 비서별 고유 색상 — 타임라인 이름표(배지)와 말풍선(카드) 테두리에 쓴다.
// 이름 목록을 따로 두지 않고, 방에서 쓰는 표시 이름을 해시로 접어 색을 정한다.
// 같은 이름은 언제나 같은 색(고정), 다른 이름은 서로 다른 색이 나오며, 새로고침·기기와 관계없이
// 같은 색이 유지된다. 이름을 바꾸면 그 이름의 색도 새로 정해진다.

/** 이름 비교 전 정규화: 유니코드 NFC, 앞뒤 공백 제거, 대소문자 무시. 빈 이름은 "assistant". */
function normalizeName(name) {
  return String(name ?? "").normalize("NFC").trim().toLowerCase() || "assistant";
}

/** FNV-1a 32비트 해시 + Murmur3 마무리 믹서 — 입력의 작은 차이도 색 성분 전체에 퍼지게 한다. */
function hash32(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

function hslToRgb(hue, sat, light) {
  const s = sat / 100;
  const l = light / 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = hue / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0;
  let g = 0;
  let b = 0;
  if (hp < 1) [r, g, b] = [c, x, 0];
  else if (hp < 2) [r, g, b] = [x, c, 0];
  else if (hp < 3) [r, g, b] = [0, c, x];
  else if (hp < 4) [r, g, b] = [0, x, c];
  else if (hp < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const m = l - c / 2;
  return [r + m, g + m, b + m];
}

/** 흰 바탕에서 글자 대비가 충분한지(상대 휘도 기준). */
function contrastOnWhite(hue, sat, light) {
  const lin = (v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const [r, g, b] = hslToRgb(hue, sat, light).map(lin);
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return 1.05 / (luminance + 0.05);
}

/**
 * 이름 하나에서 고유 색 세 가지(본색·연한 배경·테두리)를 만든다.
 * 색상(hue)은 첫 해시(0~359), 채도·밝기는 두 번째 해시(22×12)에서 뽑아 95,040가지 조합을 고르게 나눈다.
 * 밝기는 흰 바탕 글자 대비 4.5:1 이상이 될 때까지 낮춘다(노랑·연두 계열도 읽히게).
 * @returns {{color: string, soft: string, border: string}} 이름별 고유 색(본색·연한 배경·테두리).
 */
export function assistantColor(name) {
  const key = normalizeName(name);
  const hue = hash32(key) % 360;
  const detail = hash32(`${key}\u0000color`);
  const sat = 46 + (detail % 22);
  let light = 34 + ((detail >>> 8) % 12);
  while (light > 20 && contrastOnWhite(hue, sat, light) < 4.5) light -= 1;
  return {
    color: `hsl(${hue} ${sat}% ${light}%)`,
    soft: `hsl(${hue} ${sat}% ${light}% / 0.12)`,
    border: `hsl(${hue} ${sat}% ${light}% / 0.36)`,
  };
}

/** row.style 에 바로 넣을 CSS 사용자 지정 속성 문자열. */
export function assistantColorStyle(name) {
  const c = assistantColor(name);
  return `--who-color: ${c.color}; --who-soft: ${c.soft}; --who-border: ${c.border};`;
}
