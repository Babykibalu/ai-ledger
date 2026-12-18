import { useLayoutEffect, useState } from 'react';
import type { ThemeId } from '@shared/types';

export const CORE_THEMES = [
  { id: 'apple', name: 'Apple 极简风', color: '#f4f6fa' },
  { id: 'fintech', name: '暗黑金融风', color: '#090f17' },
  { id: 'cream', name: '奶油手账风', color: '#faf3e5' },
] as const satisfies readonly { id: ThemeId; name: string; color: string }[];

export const EXTRA_SKINS = [
  { id: 'default', name: '跟随主题', color: null },
  { id: 'sakura', name: '樱花淡粉', color: '#b42961' },
  { id: 'matcha', name: '森系抹茶', color: '#3f712e' },
  { id: 'midnight', name: '午夜紫霓虹', color: '#c3a1ff' },
  { id: 'ocean', name: '海盐蔚蓝', color: '#006b99' },
] as const;

export const SKINS = EXTRA_SKINS;
export type SkinId = typeof EXTRA_SKINS[number]['id'];

const THEME = 'ai_ledger_theme';
const SKIN = 'ai_ledger_skin';
const ACCENT = 'ai_ledger_accent';

function read(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function validAccent(color: string | null) {
  return color && /^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(color) ? color : null;
}

export function useTheme() {
  const [theme, setTheme] = useState<ThemeId>(() => {
    const saved = read(THEME);
    return saved === 'cream' || saved === 'fintech' ? saved : 'apple';
  });
  const [skin, setSkin] = useState<SkinId>(() => {
    const saved = read(SKIN);
    return SKINS.find(item => item.id === saved)?.id ?? 'default';
  });
  const [accent, setColor] = useState(() => validAccent(read(ACCENT)));

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.dataset.skin = skin;
    if (accent) root.style.setProperty('--skin-accent', accent);
    else root.style.removeProperty('--skin-accent');

    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
      ?? document.head.appendChild(document.createElement('meta'));
    meta.name = 'theme-color';
    meta.content = getComputedStyle(root).getPropertyValue('--bg').trim() || '#f4f6fa';

    try {
      localStorage.setItem(THEME, theme);
      localStorage.setItem(SKIN, skin);
      if (accent) localStorage.setItem(ACCENT, accent);
      else localStorage.removeItem(ACCENT);
    } catch {
      // 禁用浏览器存储时，本次会话仍可切换外观。
    }
  }, [theme, skin, accent]);

  const setCustomAccent = (color?: string | null) => setColor(validAccent(color ?? null));
  return { theme, setTheme, skin, setSkin, customAccent: accent, setCustomAccent, accent, setAccent: setCustomAccent };
}
