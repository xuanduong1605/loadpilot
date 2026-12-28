'use client';

import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';

function read(name: string) {
  return typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get(name);
}

/** State kept in the address, so a tab or filter survives a refresh and can be shared. */
export function useQueryState(name: string, fallback = ''): [string, (value: string) => void] {
  const params = useSearchParams();
  const [value, setValue] = useState(params.get(name) ?? fallback);

  // Read the address itself: params can lag behind fast typing.
  useEffect(() => { setValue(read(name) ?? fallback); }, [params, name, fallback]);

  const update = useCallback((next: string) => {
    setValue(next);
    const url = new URL(window.location.href);
    if (!next || next === fallback) url.searchParams.delete(name);
    else url.searchParams.set(name, next);
    window.history.replaceState(window.history.state, '', url);
  }, [name, fallback]);

  return [value, update];
}
