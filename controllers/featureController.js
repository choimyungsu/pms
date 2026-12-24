const db = require('../config/db');
const path = require('path');
const fs = require('fs');
const { injectStorageShim, STORAGE_SHIM } = require('../utils/featureSandbox');

/**
 * 기능설명(Feature Description) 모듈
 *  - 지식관리와 동일한 "좌측 트리 + 우측 목록" 구조
 *  - HTML 첨부파일을 업로드하면 원본 HTML 을 DB(tb_feature_docs.html_content)에 보관하고
 *    · 바로 보기 (sandbox iframe)
 *    · 소스 수정 (에디터 + 라이브 프리뷰)
 *    가 가능하다.
 *
 *  신규 테이블만 사용하므로 기존 화면/소스에 영향을 주지 않는다.
 *    tb_feature_categories : 분류 트리
 *    tb_feature_docs       : 기능설명 문서 (html_content)
 */

const HTML_MAX_BYTES = 8 * 1024 * 1024; // 8MB

/* ------------------------------------------------------------------ */
/* 공통 유틸                                                          */
/* ------------------------------------------------------------------ */

// 지정한 카테고리 + 모든 하위 카테고리 id 목록
// (MariaDB/MySQL 5.7 호환을 위해 전체 목록 조회 후 JS 확장)
async function collectCategorySubtree(rootId) {
    const [rows] = await db.query('SELECT id, parent_id FROM tb_feature_categories');
    const childrenOf = new Map();
    rows.forEach((r) => {
        const key = r.parent_id === null ? '#root' : String(r.parent_id);
        if (!childrenOf.has(key)) childrenOf.set(key, []);
        childrenOf.get(key).push(String(r.id));
    });

    const collected = [];
    const visited = new Set();
    const walk = (id) => {
        const key = String(id);
        if (visited.has(key)) return;
        visited.add(key);
        collected.push(id);
        (childrenOf.get(key) || []).forEach(walk);
    };
    walk(rootId);
    return collected;
}

// multer 로 업로드된 파일의 한글 파일명 복원
function decodeOriginalName(name) {
    if (!name) return '';
    try {
        const decoded = Buffer.from(name, 'latin1').toString('utf8');
        // 복원 결과가 깨진 문자(치환 문자)를 포함하면 원본을 그대로 쓴다.
        if (decoded.includes('\uFFFD')) return name;
        return decoded;
    } catch (e) {
        return name;
    }
}

// HTML 여부 판별 (확장자 또는 MIME)
function isHtmlFile(file) {
    if (!file) return false;
    const name = decodeOriginalName(file.originalname).toLowerCase();
    const mime = String(file.mimetype || '').toLowerCase();
    return name.endsWith('.html') || name.endsWith('.htm')
        || mime === 'text/html' || mime === 'application/xhtml+xml';
}

function normalizeDoc(row) {
    if (!row) return null;
    return {
        id: row.id,
        category_id: row.category_id,
        category_name: row.category_name || null,
        title: row.title,
        description: row.description || '',
        source_filename: row.source_filename || null,
        source_size: Number(row.source_size) || 0,
        is_active: Number(row.is_active) === 1,
        creator_id: row.creator_id,
        creator_name: row.creator_name || null,
        created_at: row.created_at,
        updated_at: row.updated_at,
        has_html: row.html_content !== null && row.html_content !== undefined && String(row.html_content).length > 0,
        html_length: row.html_content ? String(row.html_content).length : 0
    };
}

/* ------------------------------------------------------------------ */
/* 페이지 렌더                                                        */
/* ------------------------------------------------------------------ */

// 기능설명 메인 페이지 (좌: 트리 / 우: 목록)
exports.getFeaturePage = (req, res) => {
    const user = req.session.user || {};
    res.render('feature/index', {
        currentUser: user,
        page: 'feature',
        message: req.session.message,
        error: req.session.error
    });
    req.session.message = null;
    req.session.error = null;
};

// HTML 소스 편집 페이지
exports.getFeatureEditPage = async (req, res) => {
    const { id } = req.params;
    try {
        const [rows] = await db.query(
            `SELECT d.*, c.name AS category_name
               FROM tb_feature_docs d
               LEFT JOIN tb_feature_categories c ON c.id = d.category_id
              WHERE d.id = ?`,
            [id]
        );
        if (!rows.length) {
            req.session.error = '기능설명 문서를 찾을 수 없습니다.';
            return res.redirect('/feature');
        }
        res.render('feature/edit', {
            currentUser: req.session.user,
            page: 'feature',
            doc: normalizeDoc(rows[0]),
            htmlContent: rows[0].html_content || '',
            // 리치텍스트 편집으로 바로 진입 (?mode=rich)
            initialMode: req.query.mode === 'rich' ? 'rich' : 'source',
            // 미리보기(srcdoc, 불투명 origin)에서 저장소 접근 예외로 문서 스크립트가 멈추지 않도록 하는 가드
            storageShim: STORAGE_SHIM
        });
    } catch (err) {
        console.error('[feature] 편집 페이지 조회 실패:', err.code || err.message);
        req.session.error = '문서를 불러오는 중 오류가 발생했습니다.';
        res.redirect('/feature');
    }
};

// HTML 바로 보기 (sandbox iframe 안에서 렌더)
exports.getFeatureViewPage = async (req, res) => {
    const { id } = req.params;
    try {
        const [rows] = await db.query(
            'SELECT id, title, html_content FROM tb_feature_docs WHERE id = ?',
            [id]
        );
        if (!rows.length) {
            return res.status(404).send('문서를 찾을 수 없습니다.');
        }
        const html = rows[0].html_content || '';
        res.render('feature/view', {
            currentUser: req.session.user,
            page: 'feature',
            doc: { id: rows[0].id, title: rows[0].title },
            hasContent: html.length > 0,
            frameUrl: `/feature/raw/${rows[0].id}`
        });
    } catch (err) {
        console.error('[feature] 보기 페이지 조회 실패:', err.code || err.message);
        res.status(500).send('문서를 불러오는 중 오류가 발생했습니다.');
    }
};

/**
 * 원본 HTML 그대로 응답 (iframe src)
 *  - 업로드한 HTML 을 "그대로" 보여줘야 하므로 상위 레이아웃 없이 raw 로 내려준다.
 *  - sandbox iframe 안에서만 로드되도록 CSP 로 격리한다.
 *    (스크립트 실행은 허용하되, 부모 문서 접근/외부 전송은 제한)
 */
exports.getFeatureRawHtml = async (req, res) => {
    const { id } = req.params;
    try {
        const [rows] = await db.query(
            'SELECT html_content FROM tb_feature_docs WHERE id = ? AND is_active = 1',
            [id]
        );
        if (!rows.length) {
            return res.status(404).type('text/plain; charset=utf-8').send('문서를 찾을 수 없습니다.');
        }
        // 샌드박스(불투명 origin)에서는 localStorage/sessionStorage 접근이 SecurityError 를 던진다.
        // 업로드 문서가 초기화 단계에서 저장소를 읽다가 죽으면 차트/목록 렌더링까지 멈추므로,
        // 문서 스크립트보다 먼저 동작하는 메모리 저장소 대체 스크립트를 <head> 에 끼워 넣는다.
        const html = injectStorageShim(rows[0].html_content || '');
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        // 샌드박스 격리: 부모 접근 차단, 폼 전송/프레임 중첩 제한
        res.setHeader('Content-Security-Policy', "sandbox allow-scripts allow-forms allow-popups allow-modals; frame-ancestors 'self'");
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return res.send(html);
    } catch (err) {
        console.error('[feature] 원본 HTML 조회 실패:', err.code || err.message);
        res.status(500).type('text/plain; charset=utf-8').send('오류가 발생했습니다.');
    }
};

/* ------------------------------------------------------------------ */
/* 카테고리(트리) API                                                 */
/* ------------------------------------------------------------------ */

exports.getCategories = async (req, res) => {
    try {
        const [rows] = await db.query(
            'SELECT id, name, parent_id, sort_order FROM tb_feature_categories ORDER BY sort_order, name'
        );

        // 카테고리별 문서 수 (직접 보유 / 하위 포함)
        const [counts] = await db.query(
            `SELECT category_id, COUNT(*) AS cnt
               FROM tb_feature_docs
              WHERE is_active = 1 AND category_id IS NOT NULL
              GROUP BY category_id`
        );

        const ownMap = new Map();
        counts.forEach((r) => ownMap.set(String(r.category_id), Number(r.cnt) || 0));

        const childrenMap = new Map();
        rows.forEach((cat) => {
            const key = cat.parent_id === null ? '#root' : String(cat.parent_id);
            if (!childrenMap.has(key)) childrenMap.set(key, []);
            childrenMap.get(key).push(cat);
        });

        const totalMap = new Map();
        const resolveTotal = (cat) => {
            const key = String(cat.id);
            if (totalMap.has(key)) return totalMap.get(key);
            let sum = ownMap.get(key) || 0;
            (childrenMap.get(key) || []).forEach((child) => {
                sum += resolveTotal(child);
            });
            totalMap.set(key, sum);
            return sum;
        };

        res.json(rows.map((cat) => ({
            id: cat.id,
            name: cat.name,
            parent_id: cat.parent_id,
            sort_order: cat.sort_order,
            own_count: ownMap.get(String(cat.id)) || 0,
            doc_count: resolveTotal(cat)
        })));
    } catch (err) {
        console.error('[feature] 카테고리 조회 실패:', err.code || err.message);
        res.status(500).json({ message: '분류를 불러오는 중 오류가 발생했습니다.' });
    }
};

exports.createCategory = async (req, res) => {
    const { name, parent_id } = req.body || {};
    const trimmed = String(name || '').trim();
    if (!trimmed) {
        return res.status(400).json({ message: '분류명을 입력해 주세요.' });
    }
    try {
        const [result] = await db.query(
            'INSERT INTO tb_feature_categories (name, parent_id) VALUES (?, ?)',
            [trimmed, parent_id || null]
        );
        res.status(201).json({ id: result.insertId, name: trimmed, parent_id: parent_id || null });
    } catch (err) {
        console.error('[feature] 카테고리 생성 실패:', err.code || err.message);
        res.status(500).json({ message: '분류 생성 중 오류가 발생했습니다.' });
    }
};

exports.updateCategory = async (req, res) => {
    const { id } = req.params;
    const { name, parent_id } = req.body || {};
    const trimmed = String(name || '').trim();
    if (!trimmed) {
        return res.status(400).json({ message: '분류명을 입력해 주세요.' });
    }
    // 자기 자신을 부모로 지정하는 순환 방지
    if (parent_id !== null && parent_id !== undefined && String(parent_id) === String(id)) {
        return res.status(400).json({ message: '자기 자신을 상위 분류로 지정할 수 없습니다.' });
    }
    try {
        await db.query(
            'UPDATE tb_feature_categories SET name = ?, parent_id = ? WHERE id = ?',
            [trimmed, parent_id || null, id]
        );
        res.json({ message: '분류가 수정되었습니다.' });
    } catch (err) {
        console.error('[feature] 카테고리 수정 실패:', err.code || err.message);
        res.status(500).json({ message: '분류 수정 중 오류가 발생했습니다.' });
    }
};

exports.deleteCategory = async (req, res) => {
    const { id } = req.params;
    try {
        // 문서가 남아 있는 분류는 삭제하지 않는다 (실수로 문서까지 지워지는 것 방지)
        const [docs] = await db.query(
            'SELECT COUNT(*) AS cnt FROM tb_feature_docs WHERE category_id = ?',
            [id]
        );
        if (Number(docs[0].cnt) > 0) {
            return res.status(409).json({
                message: `이 분류에 문서 ${docs[0].cnt}건이 있어 삭제할 수 없습니다. 문서를 먼저 이동/삭제해 주세요.`
            });
        }
        await db.query('DELETE FROM tb_feature_categories WHERE id = ?', [id]);
        res.json({ message: '분류가 삭제되었습니다.' });
    } catch (err) {
        console.error('[feature] 카테고리 삭제 실패:', err.code || err.message);
        res.status(500).json({ message: '분류 삭제 중 오류가 발생했습니다.' });
    }
};

/* ------------------------------------------------------------------ */
/* 문서 API                                                           */
/* ------------------------------------------------------------------ */

// 목록 조회 (category_id / search / scope / include_sub)
exports.getDocs = async (req, res) => {
    const { category_id, search, scope, include_sub } = req.query;
    try {
        const where = ['d.is_active = 1'];
        const params = [];

        const hasCategory = category_id !== undefined && category_id !== null
            && String(category_id).trim() !== '' && String(category_id) !== 'null'
            && scope !== 'all';

        if (hasCategory) {
            const wantSub = (String(include_sub) === '1' || String(include_sub) === 'true');
            if (wantSub) {
                const ids = await collectCategorySubtree(category_id);
                if (ids.length > 0) {
                    where.push(`d.category_id IN (${ids.map(() => '?').join(', ')})`);
                    ids.forEach((cid) => params.push(cid));
                } else {
                    where.push('d.category_id = ?');
                    params.push(category_id);
                }
            } else {
                where.push('d.category_id = ?');
                params.push(category_id);
            }
        }

        const keyword = String(search || '').trim();
        if (keyword) {
            const like = `%${keyword}%`;
            where.push(`(
                d.title LIKE ?
                OR IFNULL(d.description, '') LIKE ?
                OR IFNULL(d.source_filename, '') LIKE ?
                OR IFNULL(c.name, '') LIKE ?
            )`);
            params.push(like, like, like, like);
        }

        const [rows] = await db.query(
            `SELECT d.id, d.category_id, d.title, d.description, d.source_filename,
                    d.source_size, d.is_active, d.creator_id, d.created_at, d.updated_at,
                    c.name AS category_name, u.name AS creator_name,
                    (d.html_content IS NOT NULL AND LENGTH(d.html_content) > 0) AS has_html_flag
               FROM tb_feature_docs d
               LEFT JOIN tb_feature_categories c ON c.id = d.category_id
               LEFT JOIN tb_user u ON u.id = d.creator_id
              WHERE ${where.join(' AND ')}
              ORDER BY d.updated_at DESC, d.id DESC`,
            params
        );

        res.json(rows.map((r) => {
            const item = normalizeDoc(r);
            item.has_html = Number(r.has_html_flag) === 1;
            return item;
        }));
    } catch (err) {
        console.error('[feature] 문서 목록 조회 실패:', err.code || err.message);
        res.status(500).json({ message: '목록을 불러오는 중 오류가 발생했습니다.' });
    }
};

// 단건 조회 (편집 화면에서 HTML 원본 로드)
exports.getDoc = async (req, res) => {
    const { id } = req.params;
    try {
        const [rows] = await db.query(
            `SELECT d.*, c.name AS category_name, u.name AS creator_name
               FROM tb_feature_docs d
               LEFT JOIN tb_feature_categories c ON c.id = d.category_id
               LEFT JOIN tb_user u ON u.id = d.creator_id
              WHERE d.id = ?`,
            [id]
        );
        if (!rows.length) {
            return res.status(404).json({ message: '문서를 찾을 수 없습니다.' });
        }
        const item = normalizeDoc(rows[0]);
        item.html_content = rows[0].html_content || '';
        res.json(item);
    } catch (err) {
        console.error('[feature] 문서 조회 실패:', err.code || err.message);
        res.status(500).json({ message: '문서를 불러오는 중 오류가 발생했습니다.' });
    }
};

/**
 * 문서 등록
 *  - multipart 로 HTML 파일을 받거나, 본문(html_content)으로 직접 받을 수 있다.
 *  - 파일이 HTML 이 아니면 거부한다.
 */
exports.createDoc = async (req, res) => {
    const { category_id, title, description, html_content } = req.body || {};
    const user = req.session.user || {};
    const file = req.file;

    try {
        if (!category_id) {
            return res.status(400).json({ message: '분류를 선택해 주세요.' });
        }
        if (file && !isHtmlFile(file)) {
            return res.status(400).json({ message: 'HTML 파일(.html/.htm)만 업로드할 수 있습니다.' });
        }
        if (file && file.size > HTML_MAX_BYTES) {
            return res.status(400).json({ message: 'HTML 파일은 8MB 이하만 업로드할 수 있습니다.' });
        }

        let html = null;
        let sourceFilename = null;
        let sourceSize = 0;

        if (file) {
            html = fs.readFileSync(file.path, 'utf8');
            sourceFilename = decodeOriginalName(file.originalname);
            sourceSize = file.size;
            // DB 에 보관하므로 업로드 임시파일은 정리
            try { fs.unlinkSync(file.path); } catch (e) { /* 무시 */ }
        } else if (typeof html_content === 'string' && html_content.length > 0) {
            html = html_content;
            sourceFilename = null;
            sourceSize = Buffer.byteLength(html_content, 'utf8');
        }

        const finalTitle = String(title || '').trim()
            || (sourceFilename ? sourceFilename.replace(/\.html?$/i, '') : '')
            || '제목 없음';

        const [result] = await db.query(
            `INSERT INTO tb_feature_docs
                (category_id, title, description, html_content, source_filename, source_size, creator_id)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [category_id, finalTitle, description || null, html, sourceFilename, sourceSize,
                user.id || null]
        );

        res.status(201).json({ id: result.insertId, message: '등록되었습니다.' });
    } catch (err) {
        if (file && file.path) { try { fs.unlinkSync(file.path); } catch (e) { /* 무시 */ } }
        console.error('[feature] 문서 등록 실패:', err.code || err.message);
        res.status(500).json({ message: '등록 중 오류가 발생했습니다.' });
    }
};

/**
 * 문서 수정
 *  - 제목/설명/분류 변경
 *  - HTML 파일을 새로 올리면 교체, html_content 로 직접 수정도 가능
 *  - remove_html=1 이면 HTML 삭제
 */
exports.updateDoc = async (req, res) => {
    const { id } = req.params;
    const { category_id, title, description, html_content, remove_html } = req.body || {};
    const file = req.file;

    try {
        const [rows] = await db.query('SELECT id FROM tb_feature_docs WHERE id = ?', [id]);
        if (!rows.length) {
            return res.status(404).json({ message: '문서를 찾을 수 없습니다.' });
        }

        if (file && !isHtmlFile(file)) {
            try { fs.unlinkSync(file.path); } catch (e) { /* 무시 */ }
            return res.status(400).json({ message: 'HTML 파일(.html/.htm)만 업로드할 수 있습니다.' });
        }

        const sets = [];
        const params = [];

        if (category_id !== undefined && category_id !== null && String(category_id) !== '') {
            sets.push('category_id = ?');
            params.push(category_id);
        }
        if (title !== undefined) {
            const trimmed = String(title).trim();
            if (trimmed) {
                sets.push('title = ?');
                params.push(trimmed);
            }
        }
        if (description !== undefined) {
            sets.push('description = ?');
            params.push(description || null);
        }

        if (file) {
            if (file.size > HTML_MAX_BYTES) {
                try { fs.unlinkSync(file.path); } catch (e) { /* 무시 */ }
                return res.status(400).json({ message: 'HTML 파일은 8MB 이하만 업로드할 수 있습니다.' });
            }
            const html = fs.readFileSync(file.path, 'utf8');
            sets.push('html_content = ?', 'source_filename = ?', 'source_size = ?');
            params.push(html, decodeOriginalName(file.originalname), file.size);
            try { fs.unlinkSync(file.path); } catch (e) { /* 무시 */ }
        } else if (remove_html !== undefined && String(remove_html) === '1') {
            sets.push('html_content = ?', 'source_filename = ?', 'source_size = ?');
            params.push(null, null, 0);
        } else if (typeof html_content === 'string') {
            // 소스 편집 저장
            sets.push('html_content = ?', 'source_size = ?');
            params.push(html_content, Buffer.byteLength(html_content, 'utf8'));
        }

        if (!sets.length) {
            return res.status(400).json({ message: '수정할 내용이 없습니다.' });
        }

        params.push(id);
        await db.query(
            `UPDATE tb_feature_docs SET ${sets.join(', ')} WHERE id = ?`,
            params
        );

        res.json({ message: '수정되었습니다.' });
    } catch (err) {
        if (file && file.path) { try { fs.unlinkSync(file.path); } catch (e) { /* 무시 */ } }
        console.error('[feature] 문서 수정 실패:', err.code || err.message);
        res.status(500).json({ message: '수정 중 오류가 발생했습니다.' });
    }
};

exports.deleteDoc = async (req, res) => {
    const { id } = req.params;
    try {
        await db.query('DELETE FROM tb_feature_docs WHERE id = ?', [id]);
        res.json({ message: '삭제되었습니다.' });
    } catch (err) {
        console.error('[feature] 문서 삭제 실패:', err.code || err.message);
        res.status(500).json({ message: '삭제 중 오류가 발생했습니다.' });
    }
};

// HTML 파일 다운로드 (보관된 원본을 파일로 내려받기)
exports.downloadHtml = async (req, res) => {
    const { id } = req.params;
    try {
        const [rows] = await db.query(
            'SELECT title, html_content, source_filename FROM tb_feature_docs WHERE id = ?',
            [id]
        );
        if (!rows.length || !rows[0].html_content) {
            return res.status(404).send('HTML 이 없는 문서입니다.');
        }
        const safeName = (rows[0].source_filename || `${rows[0].title || 'feature'}.html`)
            .replace(/[\\/:*?"<>|]/g, '_');
        const filename = /\.html?$/i.test(safeName) ? safeName : `${safeName}.html`;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Content-Disposition',
            `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
        res.send(rows[0].html_content);
    } catch (err) {
        console.error('[feature] HTML 다운로드 실패:', err.code || err.message);
        res.status(500).send('다운로드 중 오류가 발생했습니다.');
    }
};

/**
 * 리치텍스트 편집기(CKEditor) 이미지 업로드
 *  - 업로드된 이미지는 uploads/feature/ 에 저장하고 /uploads/feature/<파일명> 으로 서빙한다.
 *  - html_content 안에는 이 상대 경로가 저장되므로 /feature/raw/:id, 미리보기 모두에서 표시된다.
 */
exports.uploadImage = async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: '업로드할 이미지가 없습니다.' });
        }
        return res.json({
            success: true,
            filePath: '/uploads/feature/' + req.file.filename
        });
    } catch (err) {
        console.error('[feature] 이미지 업로드 실패:', err.code || err.message);
        return res.status(500).json({ success: false, message: '이미지 업로드 중 오류가 발생했습니다.' });
    }
};

exports.HTML_MAX_BYTES = HTML_MAX_BYTES;
