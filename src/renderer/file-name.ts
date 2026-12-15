// 파일명의 방향 제어 문자가 확장자나 일치 위치를 바꿔 보이지 않게 한다.
export function displayPath(path: string) {
  return path.replace(
    /\p{Bidi_Control}/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  )
}
