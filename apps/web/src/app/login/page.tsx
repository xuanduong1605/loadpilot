import type { Metadata } from 'next';
import { BrandLink } from '../../components/brand-link';
import { ThemeToggle } from '../../components/theme-toggle';
import { LoginForm } from '../../features/access/login-form';
import styles from '../../features/access/login.module.css';

export const metadata: Metadata = { title: 'Sign in | Loadpilot' };

export default function LoginPage() {
  return (
    <div className={styles.page}>
      <a className="skip-link" href="#login-content">Skip to sign-in form</a>

      <header className={styles.topUtility}>
        <BrandLink className={styles.brand} />
        <ThemeToggle className={styles.themeBtn} />
      </header>

      <main id="login-content" className={styles.formWrapper} tabIndex={-1}>
        <div className={styles.formContainer}>
          <LoginForm />
        </div>
      </main>
    </div>
  );
}
