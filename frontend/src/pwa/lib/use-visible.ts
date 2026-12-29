import { useEffect, useRef, useState } from "react";

/** Of een rij in de buurt van het scherm is. Een lange lijst vraagt zo alleen gegevens voor wat je ziet (of bijna ziet). */
export function useVisible<T extends HTMLElement>(margin = "300px 0px"): [React.RefObject<T | null>, boolean] {
	const ref = useRef<T>(null);
	const [visible, setVisible] = useState(typeof IntersectionObserver === "undefined");
	useEffect(() => {
		const el = ref.current;
		if (!el || typeof IntersectionObserver === "undefined") return;
		const watcher = new IntersectionObserver((entries) => setVisible(entries.some((entry) => entry.isIntersecting)), { rootMargin: margin });
		watcher.observe(el);
		return () => watcher.disconnect();
	}, [margin]);
	return [ref, visible];
}
