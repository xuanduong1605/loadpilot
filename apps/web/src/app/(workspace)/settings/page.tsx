import type { Metadata } from 'next';
import { SettingsWorkspace } from '../../../features/settings/settings-workspace';

export const metadata: Metadata = { title: 'Settings | Loadpilot' };

export default function SettingsPage() {
  return <SettingsWorkspace />;
}
