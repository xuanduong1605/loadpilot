type Brand = 'kubernetes' | 'prometheus';

const NAMES: Record<Brand, string> = { kubernetes: 'Kubernetes', prometheus: 'Prometheus' };

/** Product mark for an integration. Pass `label` when no text names it. */
export function BrandLogo({ brand, size = 18, label = false }: { brand: Brand; size?: number; label?: boolean }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" style={{ flexShrink: 0, verticalAlign: 'text-bottom' }}
      role={label ? 'img' : undefined} aria-label={label ? NAMES[brand] : undefined} aria-hidden={label ? undefined : true}>
      {brand === 'kubernetes' ? (
        <>
          <path d="M12.00 0.80L20.76 5.02L22.92 14.49L16.86 22.09L7.14 22.09L1.08 14.49L3.24 5.02Z" fill="#326ce5" stroke="#326ce5" strokeWidth="1.4" strokeLinejoin="round" />
          <circle cx="12" cy="12" r="4.9" fill="none" stroke="#fff" strokeWidth="1.2" />
          <path d="M12 12L12.00 4.40M12 12L17.94 7.26M12 12L19.41 13.69M12 12L15.30 18.85M12 12L8.70 18.85M12 12L4.59 13.69M12 12L6.06 7.26" stroke="#fff" strokeWidth="1.1" strokeLinecap="round" />
          <circle cx="12" cy="12" r="1.3" fill="#fff" />
        </>
      ) : (
        <>
          <circle cx="12" cy="12" r="11.5" fill="#e6522c" />
          <path d="M12 3.6c.5 1.7 1.6 2.4 1.5 4.2 1-.4 1.3-1.3 1.2-2.1 1.7 1.8 2.6 3.8 2.2 5.900-.2 1-.7 1.700-1.200 2.300H8.300C7.500 12.900 7 11.900 7 10.700c0-1 .4-1.900.9-2.700.2.8.6 1.300 1.200 1.600-.2-2.400 1.200-4.200 2.900-6Z" fill="#fff" />
          <path d="M7 15.300h10v1.500H7Zm1.200 2.500h7.600a3.800 2.200 0 0 1-7.600 0Z" fill="#fff" />
        </>
      )}
    </svg>
  );
}
