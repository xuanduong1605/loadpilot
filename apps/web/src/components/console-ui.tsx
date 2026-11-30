import type { ReactNode } from 'react';
import Link from 'next/link';
import { Icon } from './icon';
import styles from './console-ui.module.css';

export type BreadcrumbItem = { label: string; href?: string };

export function PageHeading({ title, description, back, breadcrumbs, actions }: {
  title: string;
  description?: string;
  back?: { href: string; label: string };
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
                  {index > 0 && <Icon name="chevron" width={13} height={13} />}
                  {crumb.href ? <Link href={crumb.href}>{crumb.label}</Link> : <span aria-current="page">{crumb.label}</span>}
                </li>
              ))}
            </ol>
          </nav>
        )}
        <div className={styles.headingTitle}>
          {back && (
            <Link className={styles.backLink} href={back.href} aria-label={back.label} title={back.label}>
              <Icon name="arrowLeft" width={19} height={19} />
            </Link>
          )}
          <div className={styles.headingText}>
            <h1>{title}</h1>
            {description && <p>{description}</p>}
          </div>
        </div>
      </div>
      {actions && <div className={styles.headingActions}>{actions}</div>}
    </header>
  );
}

export function RecordMetadata({ name, children }: { name?: string; children?: ReactNode }) {
  return <div className={styles.recordMetadata}>{name && <strong>{name}</strong>}{children && <p>{children}</p>}</div>;
}

export function StatusBadge({ children, tone = 'neutral' }: { children: ReactNode; tone?: 'neutral' | 'info' | 'success' | 'warning' | 'danger' }) {
  return <span className={styles.badge} data-tone={tone}>{children}</span>;
}
