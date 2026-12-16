const pool = require('../config/db');

/**
 * 인사평가 스키마 사전 점검 / 자동 마이그레이션
 *
 *  추가되는 것
 *   - tb_eval_item_groups  : 평가 항목 유형 (기술부서 / 사업부서 / 임원용 등)
 *   - tb_eval_group_maps   : 소속(부서) / 직책(레벨) → 항목 유형 매핑
 *   - tb_eval_items.group_id : 항목이 속한 유형 (NULL = 공통 항목)
 *   - INDEX idx_eval_items_group (group_id)
 *
 *  ※ 기존 테이블(tb_eval_periods / sheets / answers / roles / grades)은 변경하지 않습니다.
 *  ※ INFORMATION_SCHEMA 로 존재 여부를 먼저 확인하고, 없을 때만 실행 (idempotent).
 *  ※ tb_eval_items 자체가 없으면(평가 모듈 미설치) 아무 것도 하지 않습니다.
 */

const ITEMS_TABLE = 'tb_eval_items';
const GROUPS_TABLE = 'tb_eval_item_groups';
const MAPS_TABLE = 'tb_eval_group_maps';

async function tableExists(table) {
    const [rows] = await pool.query(
        `SELECT COUNT(*) AS cnt
           FROM INFORMATION_SCHEMA.TABLES
          WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) = LOWER(?)`,
        [table]
    );
    return Number(rows[0] && rows[0].cnt) > 0;
}

async function getColumns(table) {
    const [rows] = await pool.query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) = LOWER(?)`,
        [table]
    );
    return new Set(rows.map((r) => r.COLUMN_NAME.toLowerCase()));
}

async function getIndexes(table) {
    const [rows] = await pool.query(
        `SELECT DISTINCT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS
          WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) = LOWER(?)`,
        [table]
    );
    return new Set(rows.map((r) => r.INDEX_NAME.toLowerCase()));
}

async function ensureEvalSchema() {
    const result = { checked: false, createdTables: [], addedColumns: [], addedIndexes: [] };

    try {
        if (!(await tableExists(ITEMS_TABLE))) {
            // 평가 모듈 미설치 → 건너뜀
            return result;
        }
        result.checked = true;

        // 1) 평가 항목 유형
        if (!(await tableExists(GROUPS_TABLE))) {
            await pool.query(`
                CREATE TABLE IF NOT EXISTS \`${GROUPS_TABLE}\` (
                    \`id\` INT(11) NOT NULL AUTO_INCREMENT,
                    \`period_id\` INT(11) NOT NULL,
                    \`name\` VARCHAR(100) NOT NULL COLLATE 'utf8mb4_general_ci',
                    \`description\` VARCHAR(255) NULL DEFAULT NULL COLLATE 'utf8mb4_general_ci',
                    \`sort_order\` INT(11) NOT NULL DEFAULT 0,
                    \`is_default\` TINYINT(1) NOT NULL DEFAULT 0,
                    \`is_active\` TINYINT(1) NOT NULL DEFAULT 1,
                    \`created_at\` TIMESTAMP NULL DEFAULT current_timestamp(),
                    \`updated_at\` TIMESTAMP NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
                    PRIMARY KEY (\`id\`) USING BTREE,
                    UNIQUE INDEX \`uk_eval_item_group\` (\`period_id\`, \`name\`) USING BTREE,
                    CONSTRAINT \`fk_eval_item_groups_period\`
                        FOREIGN KEY (\`period_id\`) REFERENCES \`tb_eval_periods\` (\`id\`)
                        ON UPDATE CASCADE ON DELETE CASCADE
                ) COLLATE='utf8mb4_general_ci' ENGINE=InnoDB
            `);
            result.createdTables.push(GROUPS_TABLE);
            console.log(`[evalSchema] 테이블 생성: ${GROUPS_TABLE}`);
        }

        // 2) 소속/직책 → 유형 매핑
        if (!(await tableExists(MAPS_TABLE))) {
            await pool.query(`
                CREATE TABLE IF NOT EXISTS \`${MAPS_TABLE}\` (
                    \`id\` INT(11) NOT NULL AUTO_INCREMENT,
                    \`period_id\` INT(11) NOT NULL,
                    \`map_type\` VARCHAR(20) NOT NULL COLLATE 'utf8mb4_general_ci',
                    \`target_id\` INT(11) NOT NULL,
                    \`group_id\` INT(11) NOT NULL,
                    \`created_at\` TIMESTAMP NULL DEFAULT current_timestamp(),
                    PRIMARY KEY (\`id\`) USING BTREE,
                    UNIQUE INDEX \`uk_eval_group_map\` (\`period_id\`, \`map_type\`, \`target_id\`) USING BTREE,
                    INDEX \`idx_eval_group_maps_group\` (\`group_id\`) USING BTREE,
                    CONSTRAINT \`fk_eval_group_maps_period\`
                        FOREIGN KEY (\`period_id\`) REFERENCES \`tb_eval_periods\` (\`id\`)
                        ON UPDATE CASCADE ON DELETE CASCADE,
                    CONSTRAINT \`fk_eval_group_maps_group\`
                        FOREIGN KEY (\`group_id\`) REFERENCES \`tb_eval_item_groups\` (\`id\`)
                        ON UPDATE CASCADE ON DELETE CASCADE
                ) COLLATE='utf8mb4_general_ci' ENGINE=InnoDB
            `);
            result.createdTables.push(MAPS_TABLE);
            console.log(`[evalSchema] 테이블 생성: ${MAPS_TABLE}`);
        }

        // 3) 항목 → 유형 연결 컬럼
        const cols = await getColumns(ITEMS_TABLE);
        if (!cols.has('group_id')) {
            await pool.query(
                `ALTER TABLE \`${ITEMS_TABLE}\`
                    ADD COLUMN \`group_id\` INT(11) NULL DEFAULT NULL COMMENT '평가 항목 유형 id (NULL=공통)'`
            );
            cols.add('group_id');
            result.addedColumns.push('group_id');
            console.log(`[evalSchema] 컬럼 추가: ${ITEMS_TABLE}.group_id`);
        }

        // 4) 인덱스
        const idxs = await getIndexes(ITEMS_TABLE);
        if (!idxs.has('idx_eval_items_group')) {
            try {
                await pool.query(
                    `ALTER TABLE \`${ITEMS_TABLE}\` ADD INDEX \`idx_eval_items_group\` (\`group_id\`)`
                );
                result.addedIndexes.push('idx_eval_items_group');
                console.log(`[evalSchema] 인덱스 추가: ${ITEMS_TABLE}.idx_eval_items_group`);
            } catch (err) {
                console.warn('[evalSchema] 인덱스 추가 실패:', err.message);
            }
        }

        if (!result.createdTables.length && !result.addedColumns.length && !result.addedIndexes.length) {
            console.log('[evalSchema] 인사평가 스키마 점검 완료 (추가 필요 없음)');
        }

        return result;
    } catch (err) {
        console.error('[evalSchema] 스키마 점검 중 오류:', err.message);
        return { ...result, error: err.message };
    }
}

module.exports = { ensureEvalSchema };

// 직접 실행 지원: node utils/evalSchema.js
if (require.main === module) {
    ensureEvalSchema()
        .then((r) => {
            console.log('[evalSchema] 결과:', JSON.stringify(r));
            process.exit(0);
        })
        .catch(() => process.exit(1));
}
