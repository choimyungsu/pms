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

module.exports = router;
