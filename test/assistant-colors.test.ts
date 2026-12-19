import { describe, expect, it } from "vitest";
import { assistantColor, assistantColorStyle } from "../public/js/assistant-colors.js";

const HSL = /^hsl\((\d{1,3}) (\d{1,2})% (\d{1,2})%\)$/;

function parseColor(value: string) {
  const m = HSL.exec(value);
  expect(m, value).not.toBeNull();
  const [, h, s, l] = m as RegExpExecArray;
  return { hue: Number(h), sat: Number(s), light: Number(l) };
}

function contrastOnWhite(hue: number, sat: number, light: number) {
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
  const lin = (v: number) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const [rl, gl, bl] = [r + m, g + m, b + m].map(lin);
  const luminance = 0.2126 * rl + 0.7152 * gl + 0.0722 * bl;
  return 1.05 / (luminance + 0.05);
}

describe("비서별 고유 색상(이름 해시)", () => {
  it("같은 이름은 부를 때마다 같은 색이다", () => {
    for (const name of ["요약이", "검토봇", "Alice"]) {
      expect(assistantColor(name)).toEqual(assistantColor(name));
    }
  });

  it("앞뒤 공백·대소문자·유니코드 정규화(NFC)가 달라도 같은 이름은 같은 색이다", () => {
    expect(assistantColor("  요약이 ")).toEqual(assistantColor("요약이"));
    expect(assistantColor("Alice")).toEqual(assistantColor("alice"));
    const nfc = "팀원 하나".normalize("NFC");
    const nfd = "팀원 하나".normalize("NFD");
    expect(assistantColor(nfd)).toEqual(assistantColor(nfc));
  });

  it("서로 다른 이름은 서로 다른 색이 배정된다", () => {
    const names = [
      "비서 하나", "비서 둘", "비서 셋", "요약이", "검토봇", "번역이", "예약이", "기록이", "알림이", "정리봇",
      "팀원 1", "팀원 2", "팀원 3", "팀원 4", "팀원 5", "팀원 6", "팀원 7", "팀원 8",
      "Alice", "Bob", "Carol", "Dave", "Erin", "Frank",
    ];
    const colors = names.map((name) => assistantColor(name).color);
    expect(new Set(colors).size).toBe(names.length);
    const softs = names.map((name) => assistantColor(name).soft);
    expect(new Set(softs).size).toBe(names.length);
    const hues = names.map((name) => parseColor(assistantColor(name).color).hue);
    // 이름 하나에 몰리지 않고 색상환 전체에 퍼진다(24개 중 서로 다른 색상이 20개 이상).
    expect(new Set(hues).size).toBeGreaterThanOrEqual(20);
  });

  it("빈 이름·null·undefined도 같은 기본 색을 돌려준다", () => {
    const base = assistantColor("assistant");
    expect(assistantColor("")).toEqual(base);
    expect(assistantColor("   ")).toEqual(base);
    expect(assistantColor(null)).toEqual(base);
    expect(assistantColor(undefined)).toEqual(base);
  });

  it("본색은 hsl 형식이고 흰 바탕 글자 대비가 4.5:1 이상이다", () => {
    for (let i = 0; i < 60; i += 1) {
      const { color, soft, border } = assistantColor(`비서 ${i}`);
      const { hue, sat, light } = parseColor(color);
      expect(hue).toBeGreaterThanOrEqual(0);
      expect(hue).toBeLessThan(360);
      expect(sat).toBeGreaterThanOrEqual(46);
      expect(sat).toBeLessThanOrEqual(67);
      expect(light).toBeGreaterThanOrEqual(20);
      expect(light).toBeLessThanOrEqual(45);
      expect(contrastOnWhite(hue, sat, light)).toBeGreaterThanOrEqual(4.5);
      expect(soft).toBe(`hsl(${hue} ${sat}% ${light}% / 0.12)`);
      expect(border).toBe(`hsl(${hue} ${sat}% ${light}% / 0.36)`);
    }
  });

  it("assistantColorStyle은 CSS 사용자 지정 속성 세 개를 담는다", () => {
    const c = assistantColor("요약이");
    expect(assistantColorStyle("요약이")).toBe(
      `--who-color: ${c.color}; --who-soft: ${c.soft}; --who-border: ${c.border};`,
    );
  });
});
