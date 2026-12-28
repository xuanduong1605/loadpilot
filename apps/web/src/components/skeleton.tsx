import styles from './skeleton.module.css';

/** Placeholder rows at the height of the list or panel that replaces them. */
export function Skeleton({ label, rows = 4, height = 60 }: { label: string; rows?: number; height?: number }) {
  return (
    <div className={styles.skeleton} role="status" aria-label={label}>
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className={styles.row} style={{ height }} aria-hidden="true"><span /><span /></div>
      ))}
    </div>
  );
}
