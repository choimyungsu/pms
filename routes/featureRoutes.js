const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const featureController = require('../controllers/featureController');
const { isAuthenticated } = require('../middleware/auth');

/**
 * 기능설명(Feature Description) 라우트
 *  - 신규 모듈이므로 기존 라우트/화면과 경로가 겹치지 않는다. (/feature)
 */

// 업로드 임시 저장소 (DB 에 보관 후 파일은 삭제됨)
const tmpDir = path.join(__dirname, '../uploads/feature_tmp');
fs.mkdirSync(tmpDir, { recursive: true });

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, tmpDir),
    filename: (req, file, cb) => {
        const hash = crypto.randomBytes(8).toString('hex');
        cb(null, `${Date.now()}_${hash}.tmp`);
    }
});

const upload = multer({
    storage,
    limits: { fileSize: featureController.HTML_MAX_BYTES }
});

// 리치텍스트 편집기(CKEditor) 이미지 저장소 — DB 가 아닌 uploads/feature 에 보관하고 상대경로로 참조
const imageDir = path.join(__dirname, '../uploads/feature');
fs.mkdirSync(imageDir, { recursive: true });

const imageStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, imageDir),
    filename: (req, file, cb) => {
        const hash = crypto.randomBytes(6).toString('hex');
        let ext = path.extname(file.originalname || '').toLowerCase();
        // 원본 파일명 확장자를 신뢰하지 않고 MIME 기준으로 보정
        const byMime = {
            'image/png': '.png', 'image/jpeg': '.jpg', 'image/jpg': '.jpg',
            'image/gif': '.gif', 'image/webp': '.webp', 'image/svg+xml': '.svg',
            'image/bmp': '.bmp'
        };
        ext = byMime[file.mimetype] || (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp'].includes(ext) ? ext : '.png');
        cb(null, `${Date.now()}_${hash}${ext}`);
    }
});

const imageUpload = multer({
    storage: imageStorage,
    limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
    fileFilter: (req, file, cb) => {
        if (/^image\//i.test(file.mimetype || '')) return cb(null, true);
        return cb(new Error('이미지 파일만 업로드할 수 있습니다.'));
    }
});

function handleImageUpload(req, res, next) {
    imageUpload.single('image')(req, res, (err) => {
        if (!err) return next();
        const message = err instanceof multer.MulterError
            ? (err.code === 'LIMIT_FILE_SIZE' ? '이미지는 10MB 이하만 업로드할 수 있습니다.' : `업로드 오류: ${err.message}`)
            : (err.message || '업로드 오류');
        return res.status(400).json({ success: false, message });
    });
}

/* ------------------------- 페이지 ------------------------- */
router.get('/', isAuthenticated, featureController.getFeaturePage);
router.get('/view/:id', isAuthenticated, featureController.getFeatureViewPage);
router.get('/edit/:id', isAuthenticated, featureController.getFeatureEditPage);

// 원본 HTML 그대로 응답 (iframe src)
router.get('/raw/:id', isAuthenticated, featureController.getFeatureRawHtml);

/* ------------------------- 분류(트리) API ------------------------- */
router.get('/api/categories', isAuthenticated, featureController.getCategories);
router.post('/api/categories', isAuthenticated, featureController.createCategory);
router.put('/api/categories/:id', isAuthenticated, featureController.updateCategory);
router.delete('/api/categories/:id', isAuthenticated, featureController.deleteCategory);

/* ------------------------- 문서 API ------------------------- */
router.get('/api/docs', isAuthenticated, featureController.getDocs);
router.get('/api/docs/:id', isAuthenticated, featureController.getDoc);
router.post('/api/docs', isAuthenticated, upload.single('html_file'), featureController.createDoc);
router.put('/api/docs/:id', isAuthenticated, upload.single('html_file'), featureController.updateDoc);
router.delete('/api/docs/:id', isAuthenticated, featureController.deleteDoc);

// 보관된 HTML 다운로드
router.get('/api/docs/:id/download', isAuthenticated, featureController.downloadHtml);

// 리치텍스트 편집기 이미지 업로드 (CKEditor 업로드 어댑터용)
router.post('/api/upload-image', isAuthenticated, handleImageUpload, featureController.uploadImage);

module.exports = router;
