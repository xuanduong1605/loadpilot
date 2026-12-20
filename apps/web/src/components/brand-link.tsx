import Link from 'next/link';
import { Icon } from './icon';
import styles from './brand-link.module.css';

export function BrandLink({ className }: { className?: string }) {
  return (
    <Link className={className ? `${styles.brand} ${className}` : styles.brand} href="/" prefetch={false} aria-label="Loadpilot home">
      <span className={styles.mark}><Icon name="chart" width={16} height={16} /></span>
      <span className={styles.wordmark}>loadpilot<span className={styles.dot}>.</span></span>
    </Link>
  );
}
