import { useEffect, useRef } from "react";

export function useLiveScreen() {
  const live = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- track this mounted screen so an in-flight command cannot update a lost host scope
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  return live;
}
