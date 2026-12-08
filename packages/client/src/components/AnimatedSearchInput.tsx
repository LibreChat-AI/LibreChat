import React from 'react';
import { Search } from 'lucide-react';
import { JSX } from 'react/jsx-runtime';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

const AnimatedSearchInput = ({
  value,
  onChange,
  isSearching: searching,
  placeholder,
}: {
  value?: string;
  onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  isSearching?: boolean;
  placeholder: string;
}): JSX.Element => {
  const isSearching = searching === true;
  const hasValue = value != null && value.length > 0;
  const localize = useLocalize();

  const isActiveSearch = isSearching && hasValue;

  return (
    <div className="relative w-full">
      <div className="relative rounded-lg">
        <div className="relative">
          {/* Icon on the left */}
          <div className="pointer-events-none absolute inset-s-3 top-1/2 z-50 -translate-y-1/2">
            <Search
              aria-hidden="true"
              className={cn(
                'duration-theme-fast h-4 w-4 transition-colors ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none',
                isActiveSearch ? 'text-accent-primary' : 'text-text-secondary',
              )}
            />
          </div>

          {/* Input field */}
          <input
            type="text"
            value={value}
            onChange={onChange}
            placeholder={placeholder}
            aria-label={localize('com_ui_search')}
            className="peer bg-surface-secondary placeholder:text-text-secondary focus-visible:ring-focus-control duration-theme-fast relative z-20 w-full rounded-lg py-2 ps-10 pe-8 outline-hidden transition-[color,background-color,border-color,box-shadow] ease-[cubic-bezier(0.23,1,0.32,1)] focus-visible:ring-2 motion-reduce:transition-none"
          />

          {/* Subtle searching highlight overlay */}
          <div
            aria-hidden="true"
            className={cn(
              'from-accent-primary/15 via-accent-primary/10 to-accent-primary/15 duration-theme-fast pointer-events-none absolute inset-0 z-20 rounded-lg bg-gradient-to-r transition-opacity ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none',
              isActiveSearch ? 'opacity-100' : 'opacity-0',
            )}
          />

          {/* Loading indicator */}
          <div
            aria-hidden="true"
            className={cn(
              'duration-theme-fast pointer-events-none absolute inset-e-3 top-1/2 z-20 -translate-y-1/2 transition-[opacity,scale] ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none',
              isActiveSearch ? 'scale-100 opacity-100' : 'scale-95 opacity-0',
            )}
          >
            <div className="relative h-2 w-2">
              <div
                className={cn(
                  'bg-accent-primary/60 absolute inset-0 rounded-full motion-reduce:animate-none',
                  isActiveSearch && 'animate-ping',
                )}
              />
              <div className="bg-accent-primary absolute inset-0 rounded-full" />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default AnimatedSearchInput;
