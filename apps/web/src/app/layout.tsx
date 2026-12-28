import type { Metadata } from 'next';
import './styles.css';

export const metadata: Metadata = {
  title: 'Loadpilot',
  description: 'Run load tests on Kubernetes services and find the load, CPU and replicas they need.',
  icons: { icon: '/icon.svg' },
};

const themeBootstrap = `(()=>{try{var t=localStorage.getItem('loadpilot:theme');document.documentElement.dataset.theme=t==='light'?'light':'dark';var c=localStorage.getItem('loadpilot:compact-layout');if(c==='true')document.documentElement.dataset.compactLayout='true';}catch(e){document.documentElement.dataset.theme='dark';}})();`;

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" data-theme="dark" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeBootstrap }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
