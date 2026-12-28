import styles from './assistant.module.css';

/** Analysis threads are titled "service · result", shown on two lines so the result is never cut off with the name. */
export function ThreadTitle({ title }: { title: string }) {
  const split = title.indexOf(' · ');
  return (
    <span className={styles.threadTitle}>
      <span title={split > 0 ? undefined : title}>{split > 0 ? title.slice(0, split) : title}</span>
      {split > 0 && <small>{title.slice(split + 3)}</small>}
    </span>
  );
}
