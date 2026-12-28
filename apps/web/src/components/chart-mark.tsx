/** Square data mark shared by every chart. */
export function ChartMark({ x, y, size = 5, className, fill, opacity }: {
  x: number; y: number; size?: number; className?: string; fill?: string; opacity?: number;
}) {
  return <rect x={x - size / 2} y={y - size / 2} width={size} height={size} className={className} fill={fill} opacity={opacity} />;
}
