export function banner(tty: boolean, json: boolean, off: string | undefined): string {
  if (!tty || json || off === "1") return ""
  const pink = "\x1b[38;5;205m", leaf = "\x1b[38;5;108m", reset = "\x1b[0m"
  return [pink+"    ▄██▄██▄", pink+"  ▄█▀▄██▄▀█▄", pink+"  ▀██▄▀▀▄██▀"+reset+"  delta-woven",
    pink+"    ▀████▀", leaf+"   ▀█▄ ██ ▄█▀", leaf+"       ██"].map(row => row+reset+"\n").join("")
}
