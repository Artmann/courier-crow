// Hands a file to the browser to save, as a link with a download name would.
// The object URL is let go once the browser has the file.
export function saveFile(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')

  link.href = url
  link.download = filename

  try {
    document.body.append(link)
    link.click()
  } finally {
    link.remove()
    setTimeout(() => {
      URL.revokeObjectURL(url)
    }, 0)
  }
}
