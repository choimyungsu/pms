/**
 * 인사평가 서술형 답변 텍스트 표시 보정
 *
 * textarea 로 입력한 내용은 줄 앞뒤 들여쓰기/탭/연속 공백이 그대로 DB 에 저장되어
 * 결과·열람 화면(white-space: pre-wrap)에서 줄이 들쭉날쭉하게 보인다.
 *   → 표시 전용으로 "줄 앞뒤 공백 제거 + 연속 공백 1칸 + 빈 줄 정리" 만 수행한다.
 *   → 저장된 원문은 변경하지 않는다 (다시 작성/수정 시 원문 유지).
 */

function cleanEvalText(text) {
    if (text === null || text === undefined) return '';
    let s = String(text).replace(/\r\n?/g, '\n');

    // 탭/전각공백/연속 공백 → 일반 공백 1칸
    s = s.replace(/\t/g, ' ').replace(/\u00a0/g, ' ');
    s = s.replace(/[ ]{2,}/g, ' ');

    // 줄 단위로 앞뒤 공백 제거 + 빈 줄 정리
    const lines = s.split('\n').map((ln) => ln.trim());
    const out = [];
    lines.forEach((ln) => {
        if (!ln) {
            // 빈 줄은 연속으로 쌓지 않고 1줄만 유지
            if (out.length && out[out.length - 1] !== '') out.push('');
        } else {
            out.push(ln);
        }
    });
    while (out.length && out[out.length - 1] === '') out.pop();

    return out.join('\n');
}

module.exports = { cleanEvalText };
