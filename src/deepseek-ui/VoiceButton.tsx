/* DeepSeek Chat Demo src/components/chatInput/VoiceButton.tsx @ cdf9617c (MIT).
 * Copyright (c) 2026 DeepSeek. See /licenses/deepseek-chat-demo.txt.
 */
import { forwardRef } from "react";
import { IconMicFill16, IconMicOutline16 } from "../icons";
import { clsx } from "./classes";
import { Tooltip } from "./Tooltip";
import styles from "./VoiceButton.module.css";

export const VoiceButton = forwardRef<HTMLButtonElement, {
  label: string;
  recording: boolean;
  transcribing: boolean;
  disabled: boolean;
  seconds: number;
  descriptionId?: string;
  onClick: () => void;
}>(function VoiceButton({ label, recording, transcribing, disabled, seconds, descriptionId, onClick }, ref) {
  return <>
    {recording ? <span className={styles.timer} aria-hidden="true">录音中 {seconds} 秒</span> : null}
    <Tooltip content={label}>
      <button ref={ref} type="button"
        className={clsx(styles.button, recording && styles.recording, disabled && styles.disabled)}
        aria-label={label} aria-pressed={recording} aria-disabled={disabled} aria-describedby={descriptionId}
        onClick={disabled ? undefined : onClick}>
        {recording ? <span className={styles.active} data-voice-motion="recording" aria-hidden="true">
          <span className={styles.halo} />
          <span className={styles.core} />
          <span className={styles.outline}><IconMicOutline16 /></span>
          <span className={styles.glyph}><IconMicFill16 /></span>
        </span> : transcribing ? <span className={styles.loading} aria-hidden="true" /> : <IconMicOutline16 />}
      </button>
    </Tooltip>
  </>;
});
