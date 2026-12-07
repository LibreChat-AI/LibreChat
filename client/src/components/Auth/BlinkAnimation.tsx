export const BlinkAnimation = ({
  active,
  children,
}: {
  active: boolean;
  children: React.ReactNode;
}) => {
  /**
   * Keep the wrapper mounted across `active` transitions so the child does not switch
   * between a bare flex item and a block wrapper (which alters margin collapse and shifts
   * the logo). Animation comes from the `blink` keyframes in the Tailwind config rather
   * than an inline `<style>` tag, and `motion-reduce` honours reduced-motion preferences.
   */
  return (
    <div className={active ? 'animate-logo-blink motion-reduce:animate-none' : undefined}>
      {children}
    </div>
  );
};
