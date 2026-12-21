export interface Settings {
  skipBack: number;
  skipForward: number;
  speed: number;
  haptics: boolean;
  autoRewind: boolean;
  wifiOnly: boolean;
  danishMeta: boolean;
  /** Minutes a day to listen or read; 0 = no goal. */
  dailyGoal: number;
  /** When the sleep timer stops: go back this far, so nothing you dozed through is lost. */
  sleepRewind: boolean;
  /** Shake the phone while the sleep timer runs to add 10 minutes. */
  shakeExtend: boolean;
  /** At the end of a book with nothing queued: play the next in the series. */
  autoNext: boolean;
  /** Download the next book in the series when you are near the end (Wi-Fi only setting still applies). */
  autoDownloadNext: boolean;
  /** Let the browser carry downloads on with the app closed (Background Fetch), with its own progress notification. */
  bgDownloads: boolean;
  /** Remove a downloaded book this many days after you finished it (0: keep). */
  removeFinishedAfter: number;
}

const defaults: Settings = { skipBack: 15, skipForward: 30, speed: 1, haptics: true, autoRewind: true, wifiOnly: false, danishMeta: true, dailyGoal: 0, sleepRewind: true, shakeExtend: false, autoNext: false, autoDownloadNext: false, bgDownloads: true, removeFinishedAfter: 0 };

function load(): Settings {
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem('bh.settings') ?? '{}') };
  } catch {
    return { ...defaults };
  }
}

export const settings = $state<Settings>(load());

export function saveSettings() {
  localStorage.setItem('bh.settings', JSON.stringify(settings));
}
