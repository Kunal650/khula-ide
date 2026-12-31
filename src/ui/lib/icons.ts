/** Khula's own line icons, drawn on a 20 by 20 grid. */

const PATHS = {
  files: "M3.500 5.500v9.500a1.500 1.500 0 0 0 1.500 1.500h10a1.500 1.500 0 0 0 1.500-1.500V7.500A1.500 1.500 0 0 0 15 6h-4.500L8.800 4H5a1.500 1.500 0 0 0-1.500 1.500Z",
  search: "M8.800 14.100a5.300 5.300 0 1 0 0-10.600 5.300 5.300 0 0 0 0 10.600ZM12.700 12.700l4 4",
  branch: "M6 6.800v6.400M6 6.800a1.800 1.800 0 1 0 0-3.600 1.800 1.800 0 0 0 0 3.600ZM6 16.800a1.800 1.800 0 1 0 0-3.600 1.800 1.800 0 0 0 0 3.600ZM14 8.800a1.800 1.800 0 1 0 0-3.600 1.800 1.800 0 0 0 0 3.600ZM14 8.800c0 3-4.500 2.400-7.200 4.700",
  terminal: "M4 6l4 4-4 4M10.500 14.500H16",
  settings: "M3 6h7M14 6h3M3 14h3M10 14h7M12 8a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM8 16a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z",
  sprout: "M10 17V9.500M10 10.500C10 6.500 12.500 4 17 4c0 4.500-2.500 6.700-7 6.500ZM10 13C9.800 9.800 7.800 8 3.500 8c0 3.700 2.300 5.300 6.500 5Z",
  plus: "M10 4.500v11M4.500 10h11",
  minus: "M4.500 10h11",
  close: "M5.500 5.500l9 9M14.500 5.500l-9 9",
  check: "M4.500 10.500l3.700 3.700 7.300-8",
  refresh: "M15.800 8.500A6.200 6.200 0 1 0 16 11.500M16.200 4.500v4h-4",
  chevron: "M8 5.500l4.500 4.500L8 14.500",
  down: "M5.500 8l4.500 4.500L14.500 8",
  more: "M5 10h.01M10 10h.01M15 10h.01",
  file: "M6 3.500h5l3.500 3.500v8a1.500 1.500 0 0 1-1.500 1.500H6A1.500 1.500 0 0 1 4.500 15V5A1.500 1.500 0 0 1 6 3.500ZM11 3.500V7h3.500",
  fileAdd: "M14.500 9V7L11 3.500H6A1.500 1.500 0 0 0 4.500 5v10A1.500 1.500 0 0 0 6 16.500h3M14 12v5M11.500 14.500h5",
  folderAdd: "M16.500 9.500v-2A1.500 1.500 0 0 0 15 6h-4.500L8.800 4H5a1.500 1.500 0 0 0-1.500 1.500V14A1.500 1.500 0 0 0 5 15.500h4M14 12v5M11.500 14.500h5",
  collapse: "M4 4.500h12M4 15.500h12M7.500 12L10 9.500l2.500 2.500",
  history: "M4 10a6 6 0 1 0 1.800-4.300L4 7.300M4 3.800v3.500h3.500M10 6.800V10l2.300 1.500",
  log: "M4 5h2M4 10h2M4 15h2M9 5h7M9 10h7M9 15h5",
  clip: "M15.500 9.300l-5.700 5.700a3.500 3.500 0 0 1-5-5l6-6a2.300 2.300 0 0 1 3.300 3.300l-5.900 5.900a1.100 1.100 0 0 1-1.600-1.600l5.300-5.300",
  image: "M4.500 4h11A1.500 1.500 0 0 1 17 5.500v9a1.500 1.500 0 0 1-1.500 1.500h-11A1.500 1.500 0 0 1 3 14.500v-9A1.500 1.500 0 0 1 4.500 4ZM3.500 14l4-4 3 3 2.500-2.500 3.500 3.500M12.500 7.500h.01",
  pull: "M10 3.500v10M5.500 9.500L10 14l4.500-4.500M4 17h12",
  push: "M10 16.500v-10M5.500 10.500L10 6l4.500 4.500M4 3h12",
  undo: "M7.500 4.500L4 8l3.500 3.500M4 8h7.500a4 4 0 0 1 0 8H8",
  stop: "M6 6h8v8H6z",
  send: "M10 16V4.500M5.500 9L10 4.500 14.500 9",
  warn: "M10 4l7 12.500H3L10 4ZM10 9v3.500M10 14.500h.01",
  lock: "M5.500 9h9v7h-9zM7.300 9V6.700a2.700 2.700 0 0 1 5.400 0V9",
  folderOpen: "M3.500 14V5.500A1.500 1.500 0 0 1 5 4h3.800l1.700 2H14a1.500 1.500 0 0 1 1.500 1.500V9M3.500 14l1.800-4a1.500 1.500 0 0 1 1.400-1h10.300l-2 6.500a1.500 1.500 0 0 1-1.400 1H5A1.500 1.500 0 0 1 3.500 15Z",
  diff: "M6 3.500v6M3 6.500h6M11 13.500h6M4 16.500L16 3.500",
  edit: "M4 16l.8-3.500L13 4.300l2.700 2.700-8.200 8.200L4 16Z",
  download: "M10 3.500v9M6 9l4 4 4-4M4 16.500h12",
} as const;

export type IconName = keyof typeof PATHS;

const NS = "http://www.w3.org/2000/svg";

/** Decorative: the control that holds the icon carries the name. */
export function icon(name: IconName, size = 16): SVGSVGElement {
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("icon");
  const path = document.createElementNS(NS, "path");
  path.setAttribute("d", PATHS[name]);
  svg.append(path);
  return svg;
}

/** The Khula mark: a stem and two leaves that make a K. */
export function mark(size: number): SVGSVGElement {
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "7 4 20 24");
  svg.setAttribute("height", String(size));
  svg.setAttribute("width", String(Math.round((size * 20) / 24)));
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("mark");
  for (const [cls, d] of [
    ["mark-stem", "M8.500 6.500a1.500 1.500 0 0 1 3 0v19a1.500 1.500 0 0 1-3 0Z"],
    ["mark-leaf", "M12.400 15.800C12.800 9.800 16.700 5.700 25 5.500 25.100 12 21.300 16.100 12.400 15.800Z"],
    ["mark-leaf-low", "M12.400 17.800c7-.6 11.600 2 13 8-7 .9-11.700-1.700-13-8Z"],
  ] as const) {
    const path = document.createElementNS(NS, "path");
    path.setAttribute("d", d);
    path.classList.add(cls);
    svg.append(path);
  }
  return svg;
}
