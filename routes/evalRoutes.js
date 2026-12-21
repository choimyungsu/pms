const express = require('express');
const router = express.Router();
const evalController = require('../controllers/evalController');
const { isAuthenticated } = require('../middleware/auth');

/**
 * 인사평가 라우트 (/eval)
 *  - 기존 모듈과 경로 충돌 없음 (신규 경로)
 *  - 모든 라우트 로그인 필수
 */

// 페이지
router.get('/', isAuthenticated, evalController.getEvalPage);
router.get('/sheet/:id', isAuthenticated, evalController.getSheetPage);
router.get('/result/:id', isAuthenticated, evalController.getResultPage);

// 평가서 API
router.post('/api/sheets/:id/save', isAuthenticated, evalController.saveAnswers);
router.post('/api/sheets/:id/submit', isAuthenticated, evalController.submitStage);
router.post('/api/sheets/:id/grade', isAuthenticated, evalController.setGrade);
router.post('/api/sheets/:id/reopen', isAuthenticated, evalController.reopenSheet);
router.delete('/api/sheets/:id', isAuthenticated, evalController.deleteSheet);
router.post('/api/sheets/generate', isAuthenticated, evalController.generateSheets);
router.post('/api/sheets/generate-single', isAuthenticated, evalController.generateSingleSheet);

// 관리자: 평가서 결재선(평가자/진행단계) 조회 · 수정 · 조직도 기준 재계산
router.get('/api/sheets/:id/chain', isAuthenticated, evalController.getSheetChain);
router.put('/api/sheets/:id/chain', isAuthenticated, evalController.updateSheetChain);
router.post('/api/sheets/reapply-org', isAuthenticated, evalController.reapplyOrgChains);

// 기간 API
router.get('/api/periods', isAuthenticated, evalController.listPeriods);
router.post('/api/periods', isAuthenticated, evalController.createPeriod);
router.put('/api/periods/:id', isAuthenticated, evalController.updatePeriod);
router.delete('/api/periods/:id', isAuthenticated, evalController.deletePeriod);

// 항목 API
router.get('/api/items', isAuthenticated, evalController.listItems);
router.post('/api/items', isAuthenticated, evalController.createItem);
router.post('/api/items/defaults', isAuthenticated, evalController.createDefaultItems);
router.put('/api/items/:id', isAuthenticated, evalController.updateItem);
router.delete('/api/items/:id', isAuthenticated, evalController.deleteItem);

// 항목 엑셀 (템플릿 다운로드 / 업로드 → 유형별 항목 자동 등록)
router.get('/api/items/template', isAuthenticated, evalController.downloadItemsTemplate);
router.post('/api/items/upload', isAuthenticated, evalController.uploadItemExcel, evalController.importItemsExcel);

// 항목 유형 API (기술부서 / 사업부서 / 임원용 등)
router.get('/api/groups', isAuthenticated, evalController.listGroups);
router.post('/api/groups', isAuthenticated, evalController.createGroup);
router.put('/api/groups/:id', isAuthenticated, evalController.updateGroup);
router.delete('/api/groups/:id', isAuthenticated, evalController.deleteGroup);

// 소속/직책별 유형 매핑 API
router.get('/api/maps', isAuthenticated, evalController.listMaps);
router.post('/api/maps', isAuthenticated, evalController.saveMap);
router.post('/api/maps/bulk', isAuthenticated, evalController.saveMaps);
router.get('/api/departments', isAuthenticated, evalController.listDepartments);

// 역할 API
router.get('/api/roles', isAuthenticated, evalController.listRoles);
router.post('/api/roles', isAuthenticated, evalController.createRole);
router.delete('/api/roles/:id', isAuthenticated, evalController.deleteRole);

// 등급 API
router.get('/api/grades', isAuthenticated, evalController.listGrades);
router.put('/api/grades/:id', isAuthenticated, evalController.updateGrade);

// 사용자 목록
router.get('/api/users', isAuthenticated, evalController.listUsers);

module.exports = router;
