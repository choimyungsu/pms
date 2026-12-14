const db = require('../config/db');

/* ============================================================
 * 인사평가 모듈
 *  - 기존 테이블/화면과 완전히 분리된 신규 모듈 (tb_eval_*)
 *  - 평가 역할(팀장/본부장/대표)은 tb_eval_roles 로 관리
 *    → tb_user.role(admin/user) 기존 로직에 영향을 주지 않는다.
 *
 *  단계 체인
 *   level 1 (팀원)   : 본인 → 팀장 → 본부장 → 대표
 *   level 2 (팀장)   : 본인 → 본부장 → 대표
 *   level 3 (본부장) : 본인 → 대표
 *  평가자 미지정 단계는 체인에서 자동 제외된다.
 * ============================================================ */

const STAGE_META = {
    self: { key: 'self', label: '본인평가', short: '본인', color: 'primary', order: 1 },
    leader: { key: 'leader', label: '팀장평가', short: '팀장', color: 'info', order: 2 },
    division: { key: 'division', label: '본부장평가', short: '본부장', color: 'warning', order: 3 },
    ceo: { key: 'ceo', label: '대표이사평가', short: '대표', color: 'danger', order: 4 }
};

const LEVEL_LABEL = { 1: '팀원', 2: '팀장', 3: '본부장', 4: '대표이사' };

const ROLE_LABEL = {
    team_leader: '팀장',
    division_head: '본부장',
    ceo: '대표이사'
};

const DEFAULT_GRADES = [
    { code: 'S', name: '탁월', min_score: 90, max_score: 100, sort_order: 1, color: '#7c3aed' },
    { code: 'A', name: '우수', min_score: 80, max_score: 89.99, sort_order: 2, color: '#2563eb' },
    { code: 'B', name: '양호', min_score: 70, max_score: 79.99, sort_order: 3, color: '#0891b2' },
    { code: 'C', name: '보통', min_score: 60, max_score: 69.99, sort_order: 4, color: '#65a30d' },
    { code: 'D', name: '미흡', min_score: 0, max_score: 59.99, sort_order: 5, color: '#dc2626' }
];

/* ------------------------------------------------------------
 * 공통 헬퍼
 * ---------------------------------------------------------- */
const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

function toBool(v) {
    return Number(v) === 1 || v === true;
}

// 세션 사용자 → 평가 역할 집합
async function getActor(userId) {
    const [rows] = await db.query(
        'SELECT eval_role, department_id FROM tb_eval_roles WHERE user_id = ?',
        [userId]
    );
    const roles = rows.map((r) => r.eval_role);
    return {
        userId,
        roles,
        isTeamLeader: roles.includes('team_leader'),
        isDivisionHead: roles.includes('division_head'),
        isCeo: roles.includes('ceo'),
        isEvaluator: roles.length > 0,
        roleDeptId: rows.length ? rows[0].department_id : null
    };
}

// 단계 체인 계산
//  level 4(대표이사)는 자체평가만 하고 확정한다 (평가할 상위 평가자가 없음)
function buildChain(level, sheet) {
    if (level >= 4) return ['self'];

    const base = level === 3
        ? ['self', 'ceo']
        : level === 2
            ? ['self', 'division', 'ceo']
            : ['self', 'leader', 'division', 'ceo'];

    return base.filter((stage) => {
        if (stage === 'self') return true;
        if (stage === 'leader') return !!sheet.leader_id;
        if (stage === 'division') return !!sheet.division_id;
        if (stage === 'ceo') return !!sheet.ceo_id;
        return false;
    });
}

// 특정 단계의 담당자 id
function stageOwner(sheet, stage) {
    switch (stage) {
        case 'self': return sheet.evaluatee_id;
        case 'leader': return sheet.leader_id;
        case 'division': return sheet.division_id;
        case 'ceo': return sheet.ceo_id;
        default: return null;
    }
}

// 가중 합계 → 100점 환산
function computeTotal(items, answerMap) {
    let weighted = 0;
    let maxWeighted = 0;
    let scored = 0;

    items.forEach((item) => {
        const a = answerMap[item.id];
        const score = a ? num(a.score) : null;
        const max = Number(item.max_score) || 100;
        const weight = Number(item.weight) || 1;
        maxWeighted += max * weight;
        if (score !== null) {
            weighted += score * weight;
            scored += 1;
        }
    });

    if (!scored || !maxWeighted) return null;
    return Math.round((weighted / maxWeighted) * 100 * 100) / 100;
}

// 점수 → 등급
function pickGrade(grades, score) {
    if (score === null || score === undefined) return null;
    const s = Number(score);
    const hit = grades.find((g) => s >= Number(g.min_score) && s <= Number(g.max_score));
    if (hit) return hit;
    // 경계값 보정: 가장 가까운 등급
    let best = null;
    let diff = Infinity;
    grades.forEach((g) => {
        const d = Math.min(Math.abs(s - Number(g.min_score)), Math.abs(s - Number(g.max_score)));
        if (d < diff) { diff = d; best = g; }
    });
    return best;
}

// 기간별 등급표 (없으면 기본값)
async function loadGrades(periodId) {
    const [rows] = await db.query(
        `SELECT * FROM tb_eval_grades
          WHERE period_id = ? OR period_id IS NULL
          ORDER BY sort_order, min_score DESC`,
        [periodId]
    );
    const scoped = rows.filter((g) => Number(g.period_id) === Number(periodId));
    return (scoped.length ? scoped : rows).sort((a, b) => Number(b.min_score) - Number(a.min_score));
}

// 기본 등급표 보장
async function ensureGrades(periodId) {
    const [rows] = await db.query('SELECT COUNT(*) AS c FROM tb_eval_grades WHERE period_id = ?', [periodId]);
    if (Number(rows[0].c) > 0) return;
    for (const g of DEFAULT_GRADES) {
        await db.query(
            `INSERT INTO tb_eval_grades (period_id, code, name, min_score, max_score, sort_order, color)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [periodId, g.code, g.name, g.min_score, g.max_score, g.sort_order, g.color]
        );
    }
}

// 현재(또는 지정) 기간 로드
async function loadPeriod(periodId) {
    if (periodId) {
        const [rows] = await db.query('SELECT * FROM tb_eval_periods WHERE id = ?', [periodId]);
        if (rows[0]) return rows[0];
        // 잘못된 id 로 들어온 경우 현재 기간으로 대체 (기간이 있는데 "없음" 경고가 뜨는 것 방지)
    }
    const [rows] = await db.query(
        'SELECT * FROM tb_eval_periods ORDER BY is_current DESC, year DESC LIMIT 1'
    );
    return rows[0] || null;
}

async function loadItems(periodId) {
    const [rows] = await db.query(
        `SELECT * FROM tb_eval_items
          WHERE period_id = ? AND is_active = 1
          ORDER BY item_type, sort_order, id`,
        [periodId]
    );
    return rows;
}

// 시트 + 대상자/평가자 이름
async function loadSheet(sheetId) {
    const [rows] = await db.query(
        `SELECT s.*,
                e.name AS evaluatee_display_name,
                l.name AS leader_name,
                dh.name AS division_name_user,
                c.name AS ceo_name_user
           FROM tb_eval_sheets s
           LEFT JOIN tb_user e ON e.id = s.evaluatee_id
           LEFT JOIN tb_user l ON l.id = s.leader_id
           LEFT JOIN tb_user dh ON dh.id = s.division_id
           LEFT JOIN tb_user c ON c.id = s.ceo_id
          WHERE s.id = ?`,
        [sheetId]
    );
    return rows[0] || null;
}

async function loadAnswers(sheetId) {
    const [rows] = await db.query('SELECT * FROM tb_eval_answers WHERE sheet_id = ?', [sheetId]);
    return rows;
}

function answerMatrix(rows) {
    // { [stage]: { [itemId]: {content, score, comment} } }
    const m = {};
    rows.forEach((r) => {
        m[r.stage] = m[r.stage] || {};
        m[r.stage][r.item_id] = {
            content: r.content || '',
            score: r.score === null ? null : Number(r.score),
            comment: r.comment || ''
        };
    });
    return m;
}

function splitStages(s) {
    return String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
}

function nextStage(sheet, chain, justDone) {
    const idx = chain.indexOf(justDone);
    return idx >= 0 && idx + 1 < chain.length ? chain[idx + 1] : null;
}

/* ------------------------------------------------------------
 * 메인 페이지
 * ---------------------------------------------------------- */
exports.getEvalPage = async (req, res) => {
    const user = req.session.user;
    try {
        const actor = await getActor(user.id);
        const period = await loadPeriod(req.query.period_id);

        const [periods] = await db.query('SELECT * FROM tb_eval_periods ORDER BY year DESC');

        let mySheets = [];
        let pending = [];
        let teamSheets = [];
        let allSheets = [];

        if (period) {
            // 내 평가서
            const [mine] = await db.query(
                `SELECT s.*, u.name AS evaluatee_display_name
                   FROM tb_eval_sheets s
                   LEFT JOIN tb_user u ON u.id = s.evaluatee_id
                  WHERE s.period_id = ? AND s.evaluatee_id = ?`,
                [period.id, user.id]
            );
            mySheets = mine;

            // 내가 평가해야 하는 건
            const conds = [];
            const params = [period.id];
            if (actor.isTeamLeader) { conds.push('s.leader_id = ?'); params.push(user.id); }
            if (actor.isDivisionHead) { conds.push('s.division_id = ?'); params.push(user.id); }
            if (actor.isCeo) { conds.push('s.ceo_id = ?'); params.push(user.id); }

            if (conds.length) {
                const [rows] = await db.query(
                    `SELECT s.*, u.name AS evaluatee_display_name
                       FROM tb_eval_sheets s
                       LEFT JOIN tb_user u ON u.id = s.evaluatee_id
                      WHERE s.period_id = ? AND (${conds.join(' OR ')})
                      ORDER BY s.eval_level DESC, u.name`,
                    params
                );
                pending = rows;
            }

            // 관리자: 전체 현황
            if (user.role === 'admin') {
                const [rows] = await db.query(
                    `SELECT s.*, u.name AS evaluatee_display_name
                       FROM tb_eval_sheets s
                       LEFT JOIN tb_user u ON u.id = s.evaluatee_id
                      WHERE s.period_id = ?
                      ORDER BY s.eval_level DESC, u.name`,
                    [period.id]
                );
                allSheets = rows;
                teamSheets = rows;
            }
        }

        // 각 시트의 "내가 지금 할 수 있는 단계" 표시
        const annotate = (sheet) => {
            const chain = splitStages(sheet.stages);
            const done = splitStages(sheet.submitted_stages);
            const next = chain.find((s) => !done.includes(s)) || null;
            const myStage = chain.find((st) => stageOwner(sheet, st) === user.id && !done.includes(st)) || null;
            return {
                ...sheet,
                chain,
                done,
                nextStage: next,
                myStage,
                canAct: !!myStage,
                finalScore: sheet.grade_override
                    ? sheet.final_total
                    : (sheet.ceo_total ?? sheet.division_total ?? sheet.leader_total ?? sheet.self_total)
            };
        };

        const [items] = period ? [await loadItems(period.id)] : [[]];

        res.render('eval/index', {
            currentUser: user,
            page: 'eval',
            actor,
            period,
            periods,
            items,
            mySheets: mySheets.map(annotate),
            pending: pending.map(annotate),
            allSheets: allSheets.map(annotate),
            stageMeta: STAGE_META,
            levelLabel: LEVEL_LABEL,
            roleLabel: ROLE_LABEL,
            message: req.session.message,
            error: req.session.error
        });
        req.session.message = null;
        req.session.error = null;
    } catch (err) {
        console.error('[eval] 메인 페이지 오류:', err.code || err.message);
        req.session.error = '인사평가 페이지를 불러오는 중 오류가 발생했습니다.';
        res.redirect('/');
    }
};

/* ------------------------------------------------------------
 * 평가서 작성 페이지
 * ---------------------------------------------------------- */
exports.getSheetPage = async (req, res) => {
    const user = req.session.user;
    const { id } = req.params;
    const stage = req.query.stage;

    try {
        const sheet = await loadSheet(id);
        if (!sheet) {
            req.session.error = '평가서를 찾을 수 없습니다.';
            return res.redirect('/eval');
        }

        const chain = splitStages(sheet.stages);
        const done = splitStages(sheet.submitted_stages);

        // 접근 가능 단계 계산
        const myStages = chain.filter((st) => stageOwner(sheet, st) === user.id);

        let activeStage = stage;
        if (!activeStage) {
            // 내가 아직 제출하지 않은 단계 우선, 없으면 내 단계 마지막
            activeStage = myStages.find((st) => !done.includes(st)) || myStages[myStages.length - 1];
        }

        const isAdmin = user.role === 'admin';

        // 관리자는 열람만 가능(대상 단계 지정), 평가자는 본인 단계만
        if (!myStages.length && !isAdmin) {
            req.session.error = '이 평가서에 접근할 권한이 없습니다.';
            return res.redirect('/eval');
        }
        if (!activeStage) {
            activeStage = chain.find((st) => !done.includes(st)) || chain[chain.length - 1];
        }
        if (!chain.includes(activeStage)) {
            req.session.error = '해당 평가 단계가 존재하지 않습니다.';
            return res.redirect('/eval');
        }

        const period = await loadPeriod(sheet.period_id);
        const items = await loadItems(sheet.period_id);
        const matrix = answerMatrix(await loadAnswers(sheet.id));
        const grades = await loadGrades(sheet.period_id);

        // 편집 가능 여부
        const stageIndex = chain.indexOf(activeStage);
        const prevDone = chain.slice(0, stageIndex).every((st) => done.includes(st));
        const alreadyDone = done.includes(activeStage);
        const isOwner = stageOwner(sheet, activeStage) === user.id;
        // 관리자는 등급 확정 외에는 작성 불가, 열람만
        const canEdit = isOwner && !alreadyDone && prevDone && sheet.status !== 'finalized';

        // 열람 범위: 본인 단계까지의 기록만 노출 (평가자 간 비공개)
        const visibleStages = chain.slice(0, stageIndex + 1);

        res.render('eval/sheet', {
            currentUser: user,
            page: 'eval',
            sheet,
            period,
            items,
            matrix,
            grades,
            activeStage,
            chain,
            done,
            visibleStages,
            canEdit,
            alreadyDone,
            prevDone,
            isOwner,
            isAdmin,
            stageMeta: STAGE_META,
            levelLabel: LEVEL_LABEL,
            message: req.session.message,
            error: req.session.error
        });
        req.session.message = null;
        req.session.error = null;
    } catch (err) {
        console.error('[eval] 평가서 페이지 오류:', err.code || err.message);
        req.session.error = '평가서를 불러오는 중 오류가 발생했습니다.';
        res.redirect('/eval');
    }
};

/* ------------------------------------------------------------
 * 결과 조회 페이지
 * ---------------------------------------------------------- */
exports.getResultPage = async (req, res) => {
    const user = req.session.user;
    const { id } = req.params;

    try {
        const sheet = await loadSheet(id);
        if (!sheet) {
            req.session.error = '평가서를 찾을 수 없습니다.';
            return res.redirect('/eval');
        }

        const actor = await getActor(user.id);
        const chain = splitStages(sheet.stages);
        const done = splitStages(sheet.submitted_stages);
        const isAdmin = user.role === 'admin';
        const involved = chain.some((st) => stageOwner(sheet, st) === user.id);

        if (!isAdmin && !involved) {
            req.session.error = '결과를 조회할 권한이 없습니다.';
            return res.redirect('/eval');
        }

        const period = await loadPeriod(sheet.period_id);
        const items = await loadItems(sheet.period_id);
        const matrix = answerMatrix(await loadAnswers(sheet.id));
        const grades = await loadGrades(sheet.period_id);

        // 대상자 본인은 확정된 결과만 볼 수 있다.
        const isSelf = sheet.evaluatee_id === user.id;
        const visible = isAdmin || !isSelf || sheet.status === 'finalized';

        const finalScore = sheet.grade_override
            ? sheet.final_total
            : (sheet.ceo_total ?? sheet.division_total ?? sheet.leader_total ?? sheet.self_total);
        const grade = sheet.grade_override
            ? grades.find((g) => g.code === sheet.grade_override) || null
            : pickGrade(grades, finalScore);

        res.render('eval/result', {
            currentUser: user,
            page: 'eval',
            sheet,
            period,
            items,
            matrix,
            grades,
            chain,
            done,
            visible,
            finalScore,
            grade,
            isAdmin,
            stageMeta: STAGE_META,
            levelLabel: LEVEL_LABEL,
            gradeJson: JSON.stringify(grades)
        });
    } catch (err) {
        console.error('[eval] 결과 페이지 오류:', err.code || err.message);
        req.session.error = '결과를 불러오는 중 오류가 발생했습니다.';
        res.redirect('/eval');
    }
};

/* ------------------------------------------------------------
 * 평가서 API
 * ---------------------------------------------------------- */

// 임시 저장
exports.saveAnswers = async (req, res) => {
    const user = req.session.user;
    const { id } = req.params;
    const { stage, answers } = req.body || {};

    try {
        if (!STAGE_META[stage]) return res.status(400).json({ message: '잘못된 평가 단계입니다.' });

        const sheet = await loadSheet(id);
        if (!sheet) return res.status(404).json({ message: '평가서를 찾을 수 없습니다.' });

        const chain = splitStages(sheet.stages);
        const done = splitStages(sheet.submitted_stages);

        if (!chain.includes(stage)) return res.status(400).json({ message: '해당 단계가 적용되지 않았습니다.' });
        if (stageOwner(sheet, stage) !== user.id) return res.status(403).json({ message: '작성 권한이 없습니다.' });
        if (done.includes(stage)) return res.status(409).json({ message: '이미 제출된 단계입니다.' });

        const stageIndex = chain.indexOf(stage);
        const prevDone = chain.slice(0, stageIndex).every((st) => done.includes(st));
        if (!prevDone) return res.status(409).json({ message: '이전 단계가 아직 완료되지 않았습니다.' });
        if (sheet.status === 'finalized') return res.status(409).json({ message: '확정된 평가서는 수정할 수 없습니다.' });

        const list = answers && typeof answers === 'object' ? answers : {};
        const itemIds = Object.keys(list);

        for (const itemId of itemIds) {
            const a = list[itemId] || {};
            await db.query(
                `INSERT INTO tb_eval_answers (sheet_id, item_id, stage, content, score, comment)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE content = VALUES(content), score = VALUES(score), comment = VALUES(comment)`,
                [
                    sheet.id,
                    itemId,
                    stage,
                    a.content === undefined ? null : a.content,
                    a.score === undefined || a.score === '' ? null : a.score,
                    a.comment === undefined ? null : a.comment
                ]
            );
        }

        res.json({ message: '임시 저장되었습니다.' });
    } catch (err) {
        console.error('[eval] 임시저장 오류:', err.code || err.message);
        res.status(500).json({ message: '임시 저장 중 오류가 발생했습니다.' });
    }
};

// 제출
exports.submitStage = async (req, res) => {
    const user = req.session.user;
    const { id } = req.params;
    const { stage } = req.body || {};

    try {
        if (!STAGE_META[stage]) return res.status(400).json({ message: '잘못된 평가 단계입니다.' });

        const sheet = await loadSheet(id);
        if (!sheet) return res.status(404).json({ message: '평가서를 찾을 수 없습니다.' });

        const chain = splitStages(sheet.stages);
        const done = splitStages(sheet.submitted_stages);

        if (!chain.includes(stage)) return res.status(400).json({ message: '해당 단계가 적용되지 않았습니다.' });
        if (stageOwner(sheet, stage) !== user.id) return res.status(403).json({ message: '제출 권한이 없습니다.' });
        if (done.includes(stage)) return res.status(409).json({ message: '이미 제출된 단계입니다.' });

        const stageIndex = chain.indexOf(stage);
        const prevDone = chain.slice(0, stageIndex).every((st) => done.includes(st));
        if (!prevDone) return res.status(409).json({ message: '이전 단계가 아직 완료되지 않았습니다.' });

        const items = await loadItems(sheet.period_id);
        const matrix = answerMatrix(await loadAnswers(sheet.id));
        const stageAnswers = matrix[stage] || {};

        // 필수 항목 검증 (본인/팀장 평가는 서술 필수, 상위 단계는 점수만 있어도 허용)
        const missing = [];
        items.forEach((item) => {
            if (!toBool(item.is_required)) return;
            const a = stageAnswers[item.id];
            const hasContent = a && String(a.content || '').trim().length > 0;
            const hasScore = a && a.score !== null && a.score !== undefined && a.score !== '';
            if (stage === 'self' || stage === 'leader') {
                if (!hasContent && !hasScore) missing.push(item.name);
            } else if (!hasScore) {
                missing.push(item.name);
            }
        });

        if (missing.length) {
            return res.status(400).json({
                message: '필수 항목이 비어 있습니다: ' + missing.slice(0, 3).join(', ') + (missing.length > 3 ? ' 외 ' + (missing.length - 3) + '건' : '')
            });
        }

        const total = computeTotal(items, stageAnswers);
        const grades = await loadGrades(sheet.period_id);
        const grade = pickGrade(grades, total);

        // 단계별 합계 컬럼
        const totalCol = { self: 'self_total', leader: 'leader_total', division: 'division_total', ceo: 'ceo_total' }[stage];
        const atCol = { self: 'self_submitted_at', leader: 'leader_submitted_at', division: 'division_submitted_at', ceo: 'ceo_submitted_at' }[stage];

        const newDone = [...done, stage];
        const next = nextStage(sheet, chain, stage);

        const sets = [
            'submitted_stages = ?',
            'current_stage = ?',
            `${totalCol} = ?`,
            `${atCol} = NOW()`
        ];
        const params = [newDone.join(','), next || 'done', total];

        // 마지막 단계면 확정
        if (!next) {
            const finalScore = total;
            const finalGrade = grade ? grade.code : null;
            sets.push('status = ?', 'final_total = ?', 'final_grade = ?');
            params.push('finalized', finalScore, finalGrade);
        }

        params.push(sheet.id);
        await db.query(`UPDATE tb_eval_sheets SET ${sets.join(', ')} WHERE id = ?`, params);

        res.json({
            message: next ? '제출되었습니다.' : '제출 완료되어 평가가 확정되었습니다.',
            nextStage: next,
            total,
            grade: grade ? grade.code : null,
            finalized: !next
        });
    } catch (err) {
        console.error('[eval] 제출 오류:', err.code || err.message);
        res.status(500).json({ message: '제출 중 오류가 발생했습니다.' });
    }
};

// 관리자: 등급 강제 지정 / 확정 취소
exports.setGrade = async (req, res) => {
    const user = req.session.user;
    const { id } = req.params;
    const { grade_override } = req.body || {};

    try {
        if (user.role !== 'admin') return res.status(403).json({ message: '관리자만 가능합니다.' });

        const sheet = await loadSheet(id);
        if (!sheet) return res.status(404).json({ message: '평가서를 찾을 수 없습니다.' });

        const value = grade_override ? String(grade_override) : null;
        await db.query('UPDATE tb_eval_sheets SET grade_override = ? WHERE id = ?', [value, id]);
        res.json({ message: value ? '등급이 조정되었습니다.' : '등급 조정이 해제되었습니다.' });
    } catch (err) {
        console.error('[eval] 등급 지정 오류:', err.code || err.message);
        res.status(500).json({ message: '등급 지정 중 오류가 발생했습니다.' });
    }
};

// 관리자: 시트 삭제
exports.deleteSheet = async (req, res) => {
    const user = req.session.user;
    const { id } = req.params;
    try {
        if (user.role !== 'admin') return res.status(403).json({ message: '관리자만 가능합니다.' });
        await db.query('DELETE FROM tb_eval_sheets WHERE id = ?', [id]);
        res.json({ message: '삭제되었습니다.' });
    } catch (err) {
        console.error('[eval] 시트 삭제 오류:', err.code || err.message);
        res.status(500).json({ message: '삭제 중 오류가 발생했습니다.' });
    }
};

/* ------------------------------------------------------------
 * 관리자 API - 기간
 * ---------------------------------------------------------- */
exports.listPeriods = async (req, res) => {
    try {
        const [rows] = await db.query('SELECT * FROM tb_eval_periods ORDER BY year DESC');
        res.json(rows);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

exports.createPeriod = async (req, res) => {
    try {
        const { year, title, self_due, leader_due, division_due, ceo_due } = req.body || {};
        const y = Number(year);
        if (!y || y < 2000 || y > 2100) {
            return res.status(400).json({ message: '연도를 올바르게 입력해 주세요.' });
        }

        const [dup] = await db.query('SELECT id FROM tb_eval_periods WHERE year = ?', [y]);
        if (dup.length) return res.status(409).json({ message: '해당 연도의 평가 기간이 이미 있습니다.' });

        const [r] = await db.query(
            `INSERT INTO tb_eval_periods (year, title, self_due, leader_due, division_due, ceo_due)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [y, title || `${y}년 인사평가`, self_due || null, leader_due || null, division_due || null, ceo_due || null]
        );

        // 첫 기간이면 current 로
        const [cnt] = await db.query('SELECT COUNT(*) AS c FROM tb_eval_periods');
        if (Number(cnt[0].c) === 1) {
            await db.query('UPDATE tb_eval_periods SET is_current = 1 WHERE id = ?', [r.insertId]);
        }

        await ensureGrades(r.insertId);

        res.status(201).json({ id: r.insertId, message: '평가 기간이 생성되었습니다.' });
    } catch (err) {
        console.error('[eval] 기간 생성 오류:', err.code || err.message);
        res.status(500).json({ message: '기간 생성 중 오류가 발생했습니다.' });
    }
};

exports.updatePeriod = async (req, res) => {
    try {
        const { id } = req.params;
        const { title, status, self_due, leader_due, division_due, ceo_due, is_current } = req.body || {};

        const [rows] = await db.query('SELECT id FROM tb_eval_periods WHERE id = ?', [id]);
        if (!rows.length) return res.status(404).json({ message: '기간을 찾을 수 없습니다.' });

        const sets = [];
        const params = [];
        if (title !== undefined) { sets.push('title = ?'); params.push(title); }
        if (status !== undefined) { sets.push('status = ?'); params.push(status === 'closed' ? 'closed' : 'open'); }
        if (self_due !== undefined) { sets.push('self_due = ?'); params.push(self_due || null); }
        if (leader_due !== undefined) { sets.push('leader_due = ?'); params.push(leader_due || null); }
        if (division_due !== undefined) { sets.push('division_due = ?'); params.push(division_due || null); }
        if (ceo_due !== undefined) { sets.push('ceo_due = ?'); params.push(ceo_due || null); }

        if (!sets.length && is_current === undefined) {
            return res.status(400).json({ message: '수정할 내용이 없습니다.' });
        }

        if (sets.length) {
            params.push(id);
            await db.query(`UPDATE tb_eval_periods SET ${sets.join(', ')} WHERE id = ?`, params);
        }

        if (toBool(is_current)) {
            await db.query('UPDATE tb_eval_periods SET is_current = 0');
            await db.query('UPDATE tb_eval_periods SET is_current = 1 WHERE id = ?', [id]);
        }

        res.json({ message: '수정되었습니다.' });
    } catch (err) {
        console.error('[eval] 기간 수정 오류:', err.code || err.message);
        res.status(500).json({ message: '수정 중 오류가 발생했습니다.' });
    }
};

exports.deletePeriod = async (req, res) => {
    try {
        const { id } = req.params;
        const [sheets] = await db.query('SELECT COUNT(*) AS c FROM tb_eval_sheets WHERE period_id = ?', [id]);
        if (Number(sheets[0].c) > 0) {
            return res.status(409).json({ message: `평가서 ${sheets[0].c}건이 있어 삭제할 수 없습니다. 평가서를 먼저 삭제해 주세요.` });
        }
        await db.query('DELETE FROM tb_eval_periods WHERE id = ?', [id]);
        res.json({ message: '삭제되었습니다.' });
    } catch (err) {
        console.error('[eval] 기간 삭제 오류:', err.code || err.message);
        res.status(500).json({ message: '삭제 중 오류가 발생했습니다.' });
    }
};

/* ------------------------------------------------------------
 * 관리자 API - 평가 항목
 * ---------------------------------------------------------- */
exports.listItems = async (req, res) => {
    try {
        const periodId = req.query.period_id;
        if (!periodId) return res.json([]);
        const [rows] = await db.query(
            'SELECT * FROM tb_eval_items WHERE period_id = ? ORDER BY item_type, sort_order, id',
            [periodId]
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

exports.createItem = async (req, res) => {
    try {
        const {
            period_id, name, item_type, guide, placeholder,
            max_score, weight, is_required, sort_order
        } = req.body || {};

        if (!period_id) return res.status(400).json({ message: '평가 기간을 선택해 주세요.' });
        if (!name || !String(name).trim()) return res.status(400).json({ message: '항목명을 입력해 주세요.' });

        const type = item_type === 'quant' ? 'quant' : 'qual';
        const [r] = await db.query(
            `INSERT INTO tb_eval_items
                (period_id, name, item_type, input_type, guide, placeholder, max_score, weight, is_required, sort_order)
             VALUES (?, ?, ?, 'textarea', ?, ?, ?, ?, ?, ?)`,
            [
                period_id,
                String(name).trim(),
                type,
                guide || null,
                placeholder || null,
                max_score === undefined || max_score === '' ? 100 : max_score,
                weight === undefined || weight === '' ? 1 : weight,
                is_required === undefined ? 1 : (toBool(is_required) ? 1 : 0),
                sort_order === undefined || sort_order === '' ? 0 : sort_order
            ]
        );
        res.status(201).json({ id: r.insertId, message: '항목이 추가되었습니다.' });
    } catch (err) {
        console.error('[eval] 항목 생성 오류:', err.code || err.message);
        res.status(500).json({ message: '항목 추가 중 오류가 발생했습니다.' });
    }
};

exports.updateItem = async (req, res) => {
    try {
        const { id } = req.params;
        const { name, item_type, guide, placeholder, max_score, weight, is_required, sort_order, is_active } = req.body || {};

        const [rows] = await db.query('SELECT id FROM tb_eval_items WHERE id = ?', [id]);
        if (!rows.length) return res.status(404).json({ message: '항목을 찾을 수 없습니다.' });

        const sets = [];
        const params = [];
        if (name !== undefined) {
            if (!String(name).trim()) return res.status(400).json({ message: '항목명을 입력해 주세요.' });
            sets.push('name = ?'); params.push(String(name).trim());
        }
        if (item_type !== undefined) { sets.push('item_type = ?'); params.push(item_type === 'quant' ? 'quant' : 'qual'); }
        if (guide !== undefined) { sets.push('guide = ?'); params.push(guide || null); }
        if (placeholder !== undefined) { sets.push('placeholder = ?'); params.push(placeholder || null); }
        if (max_score !== undefined) { sets.push('max_score = ?'); params.push(max_score === '' ? 100 : max_score); }
        if (weight !== undefined) { sets.push('weight = ?'); params.push(weight === '' ? 1 : weight); }
        if (is_required !== undefined) { sets.push('is_required = ?'); params.push(toBool(is_required) ? 1 : 0); }
        if (sort_order !== undefined) { sets.push('sort_order = ?'); params.push(sort_order === '' ? 0 : sort_order); }
        if (is_active !== undefined) { sets.push('is_active = ?'); params.push(toBool(is_active) ? 1 : 0); }

        if (!sets.length) return res.status(400).json({ message: '수정할 내용이 없습니다.' });

        params.push(id);
        await db.query(`UPDATE tb_eval_items SET ${sets.join(', ')} WHERE id = ?`, params);
        res.json({ message: '수정되었습니다.' });
    } catch (err) {
        console.error('[eval] 항목 수정 오류:', err.code || err.message);
        res.status(500).json({ message: '수정 중 오류가 발생했습니다.' });
    }
};

exports.deleteItem = async (req, res) => {
    try {
        const { id } = req.params;
        const [ans] = await db.query('SELECT COUNT(*) AS c FROM tb_eval_answers WHERE item_id = ?', [id]);
        if (Number(ans[0].c) > 0) {
            // 응답이 있으면 비활성화 처리
            await db.query('UPDATE tb_eval_items SET is_active = 0 WHERE id = ?', [id]);
            return res.json({ message: '이미 작성된 응답이 있어 비활성화 처리했습니다.', deactivated: true });
        }
        await db.query('DELETE FROM tb_eval_items WHERE id = ?', [id]);
        res.json({ message: '삭제되었습니다.' });
    } catch (err) {
        console.error('[eval] 항목 삭제 오류:', err.code || err.message);
        res.status(500).json({ message: '삭제 중 오류가 발생했습니다.' });
    }
};

/* ------------------------------------------------------------
 * 관리자 API - 평가 역할
 * ---------------------------------------------------------- */
exports.listRoles = async (req, res) => {
    try {
        const [rows] = await db.query(
            `SELECT r.*, u.name, u.email, d.text AS dept_name
               FROM tb_eval_roles r
               JOIN tb_user u ON u.id = r.user_id
               LEFT JOIN tb_dept d ON d.id = r.department_id
              ORDER BY FIELD(r.eval_role, 'ceo', 'division_head', 'team_leader'), u.name`
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

exports.createRole = async (req, res) => {
    try {
        const { user_id, eval_role, department_id } = req.body || {};
        if (!user_id) return res.status(400).json({ message: '대상 사용자를 선택해 주세요.' });
        if (!['team_leader', 'division_head', 'ceo'].includes(eval_role)) {
            return res.status(400).json({ message: '평가 역할이 올바르지 않습니다.' });
        }

        await db.query(
            `INSERT INTO tb_eval_roles (user_id, eval_role, department_id)
             VALUES (?, ?, ?)
             ON DUPLICATE KEY UPDATE department_id = VALUES(department_id)`,
            [user_id, eval_role, department_id || null]
        );
        res.status(201).json({ message: '평가 역할이 지정되었습니다.' });
    } catch (err) {
        console.error('[eval] 역할 지정 오류:', err.code || err.message);
        res.status(500).json({ message: '역할 지정 중 오류가 발생했습니다.' });
    }
};

exports.deleteRole = async (req, res) => {
    try {
        await db.query('DELETE FROM tb_eval_roles WHERE id = ?', [req.params.id]);
        res.json({ message: '해제되었습니다.' });
    } catch (err) {
        console.error('[eval] 역할 해제 오류:', err.code || err.message);
        res.status(500).json({ message: '해제 중 오류가 발생했습니다.' });
    }
};

/* ------------------------------------------------------------
 * 사용자/부서 목록 (관리자 UI용)
 * ---------------------------------------------------------- */
exports.listUsers = async (req, res) => {
    try {
        const [rows] = await db.query(
            `SELECT u.id, u.name, u.email, u.role, u.department_id, d.text AS dept_name
               FROM tb_user u
               LEFT JOIN tb_dept d ON d.id = u.department_id
              WHERE u.is_resigned = 0
              ORDER BY d.text, u.name`
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

/* ------------------------------------------------------------
 * 관리자: 기본 평가항목 일괄 등록 (예시 템플릿)
 * ---------------------------------------------------------- */
const DEFAULT_ITEM_TEMPLATE = [
    {
        name: '① 해당 연도 주요 업무 및 성과',
        item_type: 'qual',
        guide: '올해 수행한 주요 업무와 그 성과를 구체적으로 작성해 주세요. 수치/기간 등 객관적 근거를 포함하면 좋습니다.',
        placeholder: '예) OO시스템 재구축 프로젝트 PM 수행 (2025.03~2025.09)\n- 일정 준수율 100%, 장애 0건\n- 월 평균 12건 → 3건으로 CS 감소',
        weight: 2, max_score: 100, sort_order: 1
    },
    {
        name: '② 업무 수행 과정의 어려움 및 개선 의견',
        item_type: 'qual',
        guide: '업무를 진행하며 겪은 어려움과 이를 해결한 방법, 조직/프로세스 개선 의견을 작성해 주세요.',
        placeholder: '예) 타 팀과의 요구사항 조율에 시간이 많이 소요됨\n- 개선안: 주간 정기 협의체 신설 제안',
        weight: 1, max_score: 100, sort_order: 2
    },
    {
        name: '③ 차년도 업무 목표 및 역량 개발 계획',
        item_type: 'qual',
        guide: '다음 연도에 달성하고자 하는 업무 목표와 개인 역량 개발 계획을 작성해 주세요.',
        placeholder: '예) 목표: OO시스템 안정화 및 자동화율 60% 달성\n- 역량: 클라우드 아키텍처 자격 취득 예정',
        weight: 1, max_score: 100, sort_order: 3
    },
    {
        name: '정량 목표 달성률',
        item_type: 'quant',
        guide: '연초 설정한 정량 목표(KPI)의 달성률을 점수로 평가합니다. 담당자/평가자가 점수를 입력합니다.',
        placeholder: '정량 목표 및 달성 근거를 간단히 기재',
        weight: 3, max_score: 100, sort_order: 4
    }
];

exports.createDefaultItems = async (req, res) => {
    try {
        const { period_id } = req.body || {};
        if (!period_id) return res.status(400).json({ message: '평가 기간을 선택해 주세요.' });

        const [cnt] = await db.query(
            'SELECT COUNT(*) AS c FROM tb_eval_items WHERE period_id = ?',
            [period_id]
        );
        if (Number(cnt[0].c) > 0) {
            return res.status(409).json({ message: '이미 등록된 평가항목이 있습니다. 기존 항목을 삭제한 뒤 다시 시도해 주세요.' });
        }

        let created = 0;
        for (const it of DEFAULT_ITEM_TEMPLATE) {
            await db.query(
                `INSERT INTO tb_eval_items
                    (period_id, name, item_type, input_type, guide, placeholder, max_score, weight, is_required, sort_order)
                 VALUES (?, ?, ?, 'textarea', ?, ?, ?, ?, 1, ?)`,
                [period_id, it.name, it.item_type, it.guide, it.placeholder, it.max_score, it.weight, it.sort_order]
            );
            created += 1;
        }

        res.status(201).json({ message: `기본 평가항목 ${created}건이 등록되었습니다.`, created });
    } catch (err) {
        console.error('[eval] 기본항목 생성 오류:', err.code || err.message);
        res.status(500).json({ message: '기본 항목 등록 중 오류가 발생했습니다.' });
    }
};

/* ------------------------------------------------------------
 * 관리자: 평가서 일괄 생성
 * ---------------------------------------------------------- */
exports.generateSheets = async (req, res) => {
    const user = req.session.user;
    try {
        if (user.role !== 'admin') return res.status(403).json({ message: '관리자만 가능합니다.' });

        const { period_id } = req.body || {};
        if (!period_id) return res.status(400).json({ message: '평가 기간을 선택해 주세요.' });

        const period = await loadPeriod(period_id);
        if (!period) return res.status(404).json({ message: '기간을 찾을 수 없습니다.' });

        // 평가 역할 목록
        const [roles] = await db.query(
            `SELECT r.eval_role, r.user_id, r.department_id, u.name, u.department_id AS user_dept
               FROM tb_eval_roles r JOIN tb_user u ON u.id = r.user_id`
        );

        const ceo = roles.find((r) => r.eval_role === 'ceo');

        // 부서별 팀장/본부장 (department_id 우선, 없으면 전사 1명)
        const leaderByDept = {};
        const divisionByDept = {};
        let divisionAny = null;
        roles.forEach((r) => {
            const dept = r.department_id || r.user_dept;
            if (r.eval_role === 'team_leader' && dept) leaderByDept[dept] = r.user_id;
            if (r.eval_role === 'division_head') {
                if (dept) divisionByDept[dept] = r.user_id;
                divisionAny = divisionAny || r.user_id;
            }
        });

        const [users] = await db.query(
            'SELECT id, name, role, department_id FROM tb_user WHERE is_resigned = 0 ORDER BY name'
        );

        const levelOf = (uid) => {
            if (roles.some((r) => r.user_id === uid && r.eval_role === 'ceo')) return 4;
            if (roles.some((r) => r.user_id === uid && r.eval_role === 'division_head')) return 3;
            if (roles.some((r) => r.user_id === uid && r.eval_role === 'team_leader')) return 2;
            return 1;
        };

        let created = 0;
        let skipped = 0;
        let excluded = 0;

        for (const u of users) {
            // 시스템 관리자 계정(role='admin')은 평가 역할이 없으면 평가 대상에서 제외
            const hasAnyRole = roles.some((r) => r.user_id === u.id);
            if (u.role === 'admin' && !hasAnyRole) { excluded += 1; continue; }

            const level = levelOf(u.id);

            const [existing] = await db.query(
                'SELECT id FROM tb_eval_sheets WHERE period_id = ? AND evaluatee_id = ?',
                [period_id, u.id]
            );
            if (existing.length) { skipped += 1; continue; }

            // 평가자 배정 (레벨이 높을수록 상위 평가자가 줄어든다)
            //  level 1(팀원)   : 팀장 + 본부장 + 대표
            //  level 2(팀장)   : 본부장 + 대표
            //  level 3(본부장) : 대표
            //  level 4(대표)   : 없음(자체평가로 확정)
            const leaderId = level === 1 ? (leaderByDept[u.department_id] || null) : null;
            const divisionId = level <= 2 ? (divisionByDept[u.department_id] || divisionAny || null) : null;
            const ceoId = level <= 3 ? (ceo ? ceo.user_id : null) : null;

            // 자기 자신은 평가자가 될 수 없음
            const selfFix = (v) => (v === u.id ? null : v);

            const sheet = {
                evaluatee_id: u.id,
                leader_id: selfFix(leaderId),
                division_id: selfFix(divisionId),
                ceo_id: selfFix(ceoId)
            };
            const chain = buildChain(level, sheet);

            let deptName = null;
            if (u.department_id) {
                const [d] = await db.query('SELECT text FROM tb_dept WHERE id = ?', [u.department_id]);
                deptName = d.length ? d[0].text : null;
            }

            await db.query(
                `INSERT INTO tb_eval_sheets
                    (period_id, evaluatee_id, department_id, eval_level, evaluatee_name, dept_name,
                     leader_id, division_id, ceo_id, stages, submitted_stages, current_stage)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?)`,
                [
                    period_id, u.id, u.department_id || null, level, u.name, deptName,
                    sheet.leader_id, sheet.division_id, sheet.ceo_id,
                    chain.join(','), chain[0] || 'self'
                ]
            );
            created += 1;
        }

        await ensureGrades(period_id);

        res.json({
            message: `평가서 ${created}건 생성, ${skipped}건 기존 유지`,
            created,
            skipped
        });
    } catch (err) {
        console.error('[eval] 평가서 생성 오류:', err.code || err.message);
        res.status(500).json({ message: '평가서 생성 중 오류가 발생했습니다.' });
    }
};

/* ------------------------------------------------------------
 * 관리자: 등급표 조회/수정
 * ---------------------------------------------------------- */
exports.listGrades = async (req, res) => {
    try {
        const periodId = req.query.period_id;
        if (!periodId) return res.json([]);
        res.json(await loadGrades(periodId));
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

exports.updateGrade = async (req, res) => {
    try {
        const { id } = req.params;
        const { name, min_score, max_score, color } = req.body || {};
        const sets = [];
        const params = [];
        if (name !== undefined) { sets.push('name = ?'); params.push(name); }
        if (min_score !== undefined) { sets.push('min_score = ?'); params.push(min_score); }
        if (max_score !== undefined) { sets.push('max_score = ?'); params.push(max_score); }
        if (color !== undefined) { sets.push('color = ?'); params.push(color || null); }
        if (!sets.length) return res.status(400).json({ message: '수정할 내용이 없습니다.' });
        params.push(id);
        await db.query(`UPDATE tb_eval_grades SET ${sets.join(', ')} WHERE id = ?`, params);
        res.json({ message: '수정되었습니다.' });
    } catch (err) {
        console.error('[eval] 등급 수정 오류:', err.code || err.message);
        res.status(500).json({ message: '수정 중 오류가 발생했습니다.' });
    }
};

// 관리자: 확정 취소 (재진행)
exports.reopenSheet = async (req, res) => {
    const user = req.session.user;
    try {
        if (user.role !== 'admin') return res.status(403).json({ message: '관리자만 가능합니다.' });
        const sheet = await loadSheet(req.params.id);
        if (!sheet) return res.status(404).json({ message: '평가서를 찾을 수 없습니다.' });

        const chain = splitStages(sheet.stages);
        const done = splitStages(sheet.submitted_stages);
        const reopenFrom = req.body && req.body.stage;

        let newDone = done;
        if (reopenFrom && chain.includes(reopenFrom)) {
            const idx = chain.indexOf(reopenFrom);
            newDone = chain.slice(0, idx);
        } else {
            newDone = chain.slice(0, Math.max(0, chain.length - 1));
        }
        const next = chain.find((st) => !newDone.includes(st)) || chain[0];

        await db.query(
            `UPDATE tb_eval_sheets
                SET submitted_stages = ?, current_stage = ?, status = 'in_progress',
                    final_total = NULL, final_grade = NULL
              WHERE id = ?`,
            [newDone.join(','), next, sheet.id]
        );

        res.json({ message: '재진행 상태로 되돌렸습니다.' });
    } catch (err) {
        console.error('[eval] 확정 취소 오류:', err.code || err.message);
        res.status(500).json({ message: '처리 중 오류가 발생했습니다.' });
    }
};
