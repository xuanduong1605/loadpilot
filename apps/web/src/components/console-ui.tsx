import type { ReactNode } from 'react';
import Link from 'next/link';
import { Icon } from './icon';
import styles from './console-ui.module.css';

type BreadcrumbItem = { label: string; href?: string };

export function PageHeading({ title, titleContent, description, breadcrumbs, actions }: {
  title: string;
  /** Replaces the plain heading. Must keep an h1. */
  titleContent?: ReactNode;
  description?: string;
  breadcrumbs?: BreadcrumbItem[];
  actions?: ReactNode;
}) {
  return (
    <header className={styles.heading}>
      <div className={styles.headingLead}>
        {breadcrumbs && breadcrumbs.length > 0 && (
          <nav className={styles.breadcrumbs} aria-label="Breadcrumb">
            <ol>
              {breadcrumbs.map((crumb, index) => (
                <li key={`${crumb.label}-${index}`}>
                  {index > 0 && <Icon name="chevron" width={12} height={12} />}
                  {crumb.href ? <Link href={crumb.href}>{crumb.label}</Link> : <span aria-current="page">{crumb.label}</span>}
                </li>
              ))}
            </ol>
          </nav>
        )}
        <div className={styles.headingTitle}>
          <div className={styles.headingText}>
            {titleContent ?? <h1>{title}</h1>}
            {description && <p>{description}</p>}
          </div>
        </div>
      </div>
      {actions && <div className={styles.headingActions}>{actions}</div>}
    </header>
  );
}

export function StatusBadge({ children, tone = 'neutral' }: { children: ReactNode; tone?: 'neutral' | 'info' | 'success' | 'warning' | 'danger' }) {
  return <span className={styles.badge} data-tone={tone}>{children}</span>;
}
