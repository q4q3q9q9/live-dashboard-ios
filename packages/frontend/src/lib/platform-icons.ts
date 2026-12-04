// 设备平台图标：设备卡片和顶部设备总览共用，新增平台只改这一处。
const platformIcons: Record<string, string> = {
  windows: "\u{1F5A5}", // 🖥
  android: "\u{1F4F1}", // 📱
  macos: "\u{1F4BB}", // 💻
  linux: "\u{1F427}", // 🐧
  ios: "\u{1F34E}", // 🍎（iPhone / iPad）
};

export function getPlatformIcon(platform: string): string {
  return platformIcons[platform] || "\u{1F4BB}";
}
