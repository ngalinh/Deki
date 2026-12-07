require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const XLSX = require('xlsx');

const db = require('./src/db');
const { requireAuth, requireApiKey, verifyBassoSession, isDekiAdmin, hasAccess, clearSessionCache, DEV_MODE, getDevUser, resolveDevUser, SUPER_ADMIN_EMAIL } = require('./src/auth');
const { runMigrations } = require('./src/migrate');

const app = express();
const PORT = process.env.PORT || 3000;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '50mb' }));

// ===== Serve frontend (root-level files) =====
const ROOT_DIR = path.resolve(__dirname, '..');
// Không cache index.html → mỗi lần reload luôn lấy bản mới nhất (tránh dính JS cũ)
app.use((req, res, next) => {
    if (req.path === '/' || req.path.endsWith('.html')) res.set('Cache-Control', 'no-store');
    next();
});
app.use(express.static(ROOT_DIR, { index: false }));

// Helper middleware: chỉ cho admin
function requireAdmin() {
    return (req, res, next) => {
        if (!req.user || !req.user.isDekiAdmin) {
            return res.status(403).json({ success: false, error: 'Chỉ admin mới được phép' });
        }
        next();
    };
}

// ===== Health =====
app.get('/health', (req, res) => res.json({ ok: true }));

// ===== Auth: /api/me =====
// Frontend tự gọi để check login + lấy roles + isDekiAdmin
app.get('/api/me', async (req, res) => {
    if (DEV_MODE) return res.json({ success: true, user: await resolveDevUser(req) });
    const cookie = req.headers.cookie || '';
    const user = await verifyBassoSession(cookie);
    if (!user) {
        return res.status(401).json({
            success: false,
            error: 'Chưa đăng nhập basso.vn',
            code: 'NOT_LOGGED_IN'
        });
    }
    const access = await hasAccess(user.email);
    if (!access) {
        return res.status(403).json({
            success: false,
            error: 'Bạn chưa được phân quyền sử dụng Deki. Liên hệ admin để được cấp quyền.',
            code: 'NO_DEKI_ACCESS',
            email: user.email
        });
    }
    user.isDekiAdmin = await isDekiAdmin(user.email);
    res.json({ success: true, user });
});

// ===== Customers API =====

// GET /api/customers - list customers KÈM allOrders + monthlyData + dailyData để frontend tính chart
// Phân quyền: admin thấy hết; non-admin chỉ thấy đơn theo kênh sale được gán cho email
app.get('/api/customers', requireAuth(), async (req, res) => {
    try {
        const isAdmin = !!req.user.isDekiAdmin;
        const saleChannels = req.user.saleChannels || [];

        // Non-admin chưa được phân kênh sale nào → không thấy gì
        if (!isAdmin && saleChannels.length === 0) {
            return res.json({
                success: true,
                data: [],
                notice: 'Tài khoản chưa được phân kênh sale. Liên hệ admin để được cấp.'
            });
        }

        // Build query — filter orders theo KÊNH SALE của tài khoản nếu không phải admin
        const orderWhere = isAdmin ? '' : `WHERE sale_channel IN (${saleChannels.map(() => '?').join(',')})`;
        const orderParams = isAdmin ? [] : [...saleChannels];

        const allOrders = await db.query(
            `SELECT customer_id, order_code, DATE_FORMAT(order_date, '%d-%b-%Y') AS date,
                    order_date, website, brand, employee, sale_channel, amount
             FROM deki_orders ${orderWhere}
             ORDER BY order_date DESC`,
            orderParams
        );

        // Lấy danh sách customer_id có orders sau khi filter
        const customerIds = [...new Set(allOrders.map(o => o.customer_id))];
        let customers = [];
        if (isAdmin) {
            customers = await db.query(`
                SELECT id, name, phone, segment, total_orders AS orders, total_revenue AS revenue
                FROM deki_customers ORDER BY total_revenue DESC
            `);
        } else if (customerIds.length > 0) {
            // Non-admin: chỉ lấy customers có orders → tính orders/revenue từ filtered orders
            const placeholders = customerIds.map(() => '?').join(',');
            customers = await db.query(
                `SELECT id, name, phone, segment FROM deki_customers WHERE id IN (${placeholders})`,
                customerIds
            );
            // Compute orders/revenue per customer từ filtered orders
            const stats = new Map();
            for (const o of allOrders) {
                const s = stats.get(o.customer_id) || { orders: 0, revenue: 0 };
                s.orders += 1;
                s.revenue += Number(o.amount) || 0;
                stats.set(o.customer_id, s);
            }
            customers = customers.map(c => ({
                ...c,
                orders: stats.get(c.id)?.orders || 0,
                revenue: stats.get(c.id)?.revenue || 0
            })).sort((a, b) => b.revenue - a.revenue);
        }

        // Group orders by customer_id
        const byCustomer = new Map();
        for (const o of allOrders) {
            const arr = byCustomer.get(o.customer_id) || [];
            arr.push(o);
            byCustomer.set(o.customer_id, arr);
        }

        const result = customers.map(c => {
            const orders = byCustomer.get(c.id) || [];
            const websites = new Set();
            const brands = new Set();
            const employees = new Set();
            const monthlyData = {};
            const dailyData = {};
            const allOrdersOut = [];

            for (const o of orders) {
                if (o.website && o.website !== 'N/A') websites.add(o.website);
                if (o.brand) brands.add(o.brand);
                if (o.employee) employees.add(o.employee);

                const amount = Number(o.amount) || 0;
                allOrdersOut.push({
                    code: o.order_code || '',
                    date: o.date || '',
                    website: o.website || '',
                    brand: o.brand || '',
                    employee: o.employee || '',
                    saleChannel: o.sale_channel || '',
                    amount
                });

                if (o.order_date) {
                    const ymd = o.order_date instanceof Date
                        ? o.order_date.toISOString().slice(0, 10)
                        : String(o.order_date).slice(0, 10);
                    const ym = ymd.slice(0, 7);

                    if (!monthlyData[ym]) monthlyData[ym] = { orders: 0, revenue: 0 };
                    monthlyData[ym].orders += 1;
                    monthlyData[ym].revenue += amount;

                    if (!dailyData[ymd]) dailyData[ymd] = { orders: 0, revenue: 0 };
                    dailyData[ymd].orders += 1;
                    dailyData[ymd].revenue += amount;
                }
            }

            return {
                id: c.id,
                name: c.name,
                phone: c.phone || '',
                segment: c.segment,
                orders: Number(c.orders) || 0,
                revenue: Number(c.revenue) || 0,
                websites: Array.from(websites),
                brands: Array.from(brands),
                employees: Array.from(employees),
                monthlyData,
                dailyData,
                allOrders: allOrdersOut
            };
        });
        res.json({ success: true, data: result });
    } catch (e) {
        console.error('[api/customers] error:', e);
        res.status(500).json({ success: false, error: e.message });
    }
});

// GET /api/customers/:id/orders - all orders của 1 khách (filter theo kênh sale nếu non-admin)
app.get('/api/customers/:id/orders', requireAuth(), async (req, res) => {
    try {
        const id = Number(req.params.id);
        const isAdmin = !!req.user.isDekiAdmin;
        const saleChannels = req.user.saleChannels || [];
        if (!isAdmin && saleChannels.length === 0) return res.json({ success: true, data: [] });

        const where = isAdmin
            ? 'WHERE customer_id = ?'
            : `WHERE customer_id = ? AND sale_channel IN (${saleChannels.map(() => '?').join(',')})`;
        const params = isAdmin ? [id] : [id, ...saleChannels];

        const orders = await db.query(
            `SELECT order_code AS code, DATE_FORMAT(order_date, '%d-%b-%Y') AS date,
                    website, brand, employee, amount
             FROM deki_orders ${where} ORDER BY order_date DESC`,
            params
        );
        const result = orders.map(o => ({ ...o, amount: Number(o.amount) || 0 }));
        res.json({ success: true, data: result });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// POST /api/customers/import - upload Excel, parse, bulk insert (admin only)
app.post('/api/customers/import', requireAuth(), requireAdmin(), upload.single('file'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ success: false, error: 'Thiếu file Excel' });
    }
    try {
        const workbook = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true });
        const sheet = workbook.Sheets[workbook.SheetNames[0]];
        const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: null });

        // Detect header row
        let headerRowIndex = -1;
        for (let i = 0; i < Math.min(rows.length, 10); i++) {
            if (rows[i] && rows[i].some(cell => cell && String(cell).toLowerCase().includes('khách hàng'))) {
                headerRowIndex = i;
                break;
            }
        }
        if (headerRowIndex === -1) {
            return res.status(400).json({ success: false, error: 'Không tìm thấy header (cột "Khách Hàng")' });
        }

        const headers = rows[headerRowIndex].map(h => h ? String(h).toLowerCase().trim() : '');
        const colIdx = {
            date: headers.findIndex(h => h.includes('thời gian')),
            code: headers.findIndex(h => h.includes('mã đơn')),
            customer: headers.findIndex(h => h.includes('khách hàng')),
            phone: headers.findIndex(h => h.includes('điện thoại') || h.includes('sđt') || h.includes('số đt')),
            brand: headers.findIndex(h => h === 'brand'),
            segment: headers.findIndex(h => h.includes('phân nhóm')),
            employee: headers.findIndex(h => h.includes('nhân viên')),
            saleChannel: headers.findIndex(h => h.includes('kênh sale')),
            website: headers.findIndex(h => h === 'website'),
            tyGia: headers.findIndex(h => h.includes('tỷ giá') || h.includes('tỉ giá')),
            shipQt: headers.findIndex(h => h.includes('ship quốc tế')),
            phuThu: headers.findIndex(h => h.includes('phụ thu')),
            giamGia: headers.findIndex(h => h === 'giảm giá' || (h.includes('giảm giá') && !h.includes('lý do'))),
            lyDoGiamGia: headers.findIndex(h => h.includes('lý do')),
            total: headers.findIndex(h => h.includes('thành tiền'))
        };
        if (colIdx.customer === -1 || colIdx.total === -1) {
            return res.status(400).json({ success: false, error: 'Thiếu cột bắt buộc (Khách Hàng, Thành tiền)' });
        }
        // Map tên kênh sale hiển thị trong file → mã chuẩn (khớp sale_channel Basso). Không khớp → null.
        const CHAN_MAP = { 'basso': 'basso', 'linh dương': 'linh_duong', 'linh thảo': 'linh_thao', 'kênh co': 'keho_co', 'shipus': 'shipus', 'cty': 'cty' };
        const toChanCode = (v) => CHAN_MAP[String(v == null ? '' : v).trim().toLowerCase()] || null;

        const dataRows = rows.slice(headerRowIndex + 1).filter(r => r && r[colIdx.customer]);

        // Parse rows → list orders + customers
        // Key khách = name + phone → cùng tên khác SĐT là 2 khách riêng
        const custKey = (name, phone) => `${String(name||'').trim().toLowerCase()} ${String(phone||'').trim()}`;
        const customersMap = new Map(); // key → { name, phone, segment }
        const orders = [];

        // Chuẩn hoá SĐT "00" lỗi (không tồn tại trên Basso) → "09". Hỏi Basso 1 lần cho các số "00".
        const rawZeroPhones = dataRows
            .map(r => (colIdx.phone !== -1 && r[colIdx.phone] != null) ? String(r[colIdx.phone]).trim() : '')
            .filter(p => /^00/.test(p.replace(/\D/g, '')));
        const zeroMap = await resolveZeroZeroPhones(rawZeroPhones);

        for (const row of dataRows) {
            const name = String(row[colIdx.customer]).trim();
            if (!name) continue;
            const segment = colIdx.segment !== -1 && row[colIdx.segment] ? String(row[colIdx.segment]).trim() : null;
            let phone = colIdx.phone !== -1 && row[colIdx.phone] != null ? String(row[colIdx.phone]).trim() : '';
            if (phone && zeroMap.has(phone)) phone = zeroMap.get(phone);
            const key = custKey(name, phone);
            if (!customersMap.has(key)) {
                customersMap.set(key, { name, phone, segment });
            } else if (segment && !customersMap.get(key).segment) {
                customersMap.get(key).segment = segment;
            }

            const dateVal = row[colIdx.date];
            let orderDate = null;
            if (dateVal) {
                if (dateVal instanceof Date) {
                    orderDate = dateVal.toISOString().slice(0, 10);
                } else if (typeof dateVal === 'number') {
                    const epoch = new Date(1899, 11, 30);
                    const d = new Date(epoch.getTime() + dateVal * 86400000);
                    orderDate = d.toISOString().slice(0, 10);
                } else {
                    const str = String(dateVal).trim();
                    const m1 = str.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
                    if (m1) {
                        const months = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
                        const mm = months[m1[2].toLowerCase()];
                        if (mm) orderDate = `${m1[3]}-${mm}-${m1[1].padStart(2, '0')}`;
                    } else {
                        const m2 = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
                        if (m2) orderDate = `${m2[3]}-${m2[2].padStart(2, '0')}-${m2[1].padStart(2, '0')}`;
                    }
                }
            }

            // Parse số: bỏ dấu phẩy ngăn cách nghìn ("735,372" → 735372), giữ dấu chấm thập phân.
            const numAt = (i) => {
                if (i === -1 || row[i] == null || row[i] === '') return 0;
                const n = Number(String(row[i]).replace(/[^\d.-]/g, ''));
                return Number.isFinite(n) ? n : 0;
            };
            orders.push({
                customerKey: key,
                code: colIdx.code !== -1 && row[colIdx.code] ? String(row[colIdx.code]).trim() : null,
                date: orderDate,
                website: colIdx.website !== -1 && row[colIdx.website] ? String(row[colIdx.website]).trim() : null,
                brand: colIdx.brand !== -1 && row[colIdx.brand] ? String(row[colIdx.brand]).trim() : null,
                employee: colIdx.employee !== -1 && row[colIdx.employee] ? String(row[colIdx.employee]).trim() : null,
                saleChannel: colIdx.saleChannel !== -1 ? toChanCode(row[colIdx.saleChannel]) : null,
                tyGia: numAt(colIdx.tyGia),
                shipQt: numAt(colIdx.shipQt),
                phuThu: numAt(colIdx.phuThu),
                giamGia: numAt(colIdx.giamGia),
                lyDoGiamGia: null, // Cột "Lý do giảm giá" không dùng trên Deki → bỏ qua giá trị (tránh lỗi "Data too long" khi giá trị dài)
                amount: numAt(colIdx.total)
            });
        }

        // Insert customers (UPSERT)
        const conn = await db.getPool().getConnection();
        try {
            await conn.beginTransaction();

            // Upsert customers (theo name + phone)
            for (const info of customersMap.values()) {
                await conn.execute(
                    `INSERT INTO deki_customers (name, phone, segment) VALUES (?, ?, ?)
                     ON DUPLICATE KEY UPDATE
                        segment = COALESCE(VALUES(segment), segment)`,
                    [info.name, info.phone, info.segment]
                );
            }

            // Fetch customer id map (key = name + phone)
            const [custRows] = await conn.execute('SELECT id, name, phone FROM deki_customers');
            const idMap = new Map(custRows.map(r => [custKey(r.name, r.phone), r.id]));

            // Insert orders (skip duplicate codes)
            let inserted = 0;
            const batchSize = 500;
            for (let i = 0; i < orders.length; i += batchSize) {
                const batch = orders.slice(i, i + batchSize);
                const values = [];
                const placeholders = [];
                for (const o of batch) {
                    const cid = idMap.get(o.customerKey);
                    if (!cid) continue;
                    placeholders.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
                    values.push(cid, o.code, o.date, o.website, o.brand, o.employee, o.saleChannel,
                        o.tyGia, o.shipQt, o.phuThu, o.giamGia, o.lyDoGiamGia, o.amount);
                }
                if (placeholders.length > 0) {
                    // UPSERT theo order_code: đơn đã có sẽ được cập nhật lại (ngày hoàn thành,
                    // thành tiền, nhân viên... có thể đổi giữa các lần xuất) → tránh dữ liệu kẹt.
                    const sql = `INSERT INTO deki_orders
                        (customer_id, order_code, order_date, website, brand, employee, sale_channel,
                         ty_gia, ship_quoc_te, phu_thu, giam_gia, ly_do_giam_gia, amount)
                        VALUES ${placeholders.join(', ')}
                        ON DUPLICATE KEY UPDATE
                            customer_id = VALUES(customer_id),
                            order_date = VALUES(order_date),
                            website = VALUES(website),
                            brand = VALUES(brand),
                            employee = VALUES(employee),
                            sale_channel = VALUES(sale_channel),
                            ty_gia = VALUES(ty_gia),
                            ship_quoc_te = VALUES(ship_quoc_te),
                            phu_thu = VALUES(phu_thu),
                            giam_gia = VALUES(giam_gia),
                            ly_do_giam_gia = VALUES(ly_do_giam_gia),
                            amount = VALUES(amount)`;
                    const [r] = await conn.execute(sql, values);
                    inserted += r.affectedRows;
                }
            }

            // Update customer aggregates
            await conn.execute(`
                UPDATE deki_customers c
                LEFT JOIN (
                    SELECT customer_id, COUNT(*) AS cnt, SUM(amount) AS total
                    FROM deki_orders GROUP BY customer_id
                ) o ON o.customer_id = c.id
                SET c.total_orders = COALESCE(o.cnt, 0), c.total_revenue = COALESCE(o.total, 0)
            `);

            await conn.commit();

            res.json({
                success: true,
                customers: customersMap.size,
                orders_inserted: inserted,
                orders_total: orders.length
            });
        } catch (e) {
            await conn.rollback();
            throw e;
        } finally {
            conn.release();
        }
    } catch (e) {
        console.error('[api/import] error:', e);
        res.status(500).json({ success: false, error: e.message });
    }
});

// ===== Permissions API (admin only) =====

// GET /api/permissions - list users
app.get('/api/permissions', requireAuth(), requireAdmin(), async (req, res) => {
    try {
        const rows = await db.query('SELECT email, name, staff_name, sale_channel, is_admin, created_at FROM deki_permissions ORDER BY created_at DESC');
        // staff_name → mảng (tương thích ngược chuỗi đơn cũ)
        const data = rows.map(r => {
            let staffNames = [];
            if (r.staff_name) {
                try { const p = JSON.parse(r.staff_name); staffNames = Array.isArray(p) ? p : [String(r.staff_name)]; }
                catch { staffNames = [String(r.staff_name)]; }
            }
            return {
                ...r,
                is_admin: Number(r.is_admin) === 1 ? 1 : 0,
                is_super_admin: !!SUPER_ADMIN_EMAIL && String(r.email).toLowerCase() === SUPER_ADMIN_EMAIL,
                staff_names: staffNames,
                sale_channels: parseChannels(r.sale_channel)
            };
        });
        res.json({ success: true, data, super_admin: SUPER_ADMIN_EMAIL || null });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// GET /api/employees - danh sách tên nhân viên trong dữ liệu (cho admin chọn map)
app.get('/api/employees', requireAuth(), requireAdmin(), async (req, res) => {
    try {
        const rows = await db.query(
            `SELECT DISTINCT employee FROM deki_orders
             WHERE employee IS NOT NULL AND employee != ''
             ORDER BY employee`
        );
        res.json({ success: true, data: rows.map(r => r.employee) });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// Mã kênh sale (khớp sale_channel của Basso Partner API)
const SALE_CHANNELS = ['basso', 'linh_duong', 'linh_thao', 'keho_co', 'shipus', 'cty'];
// sale_channel lưu JSON mảng nhiều kênh; tương thích ngược chuỗi đơn cũ.
const parseChannels = (raw) => {
    if (!raw) return [];
    try { const p = JSON.parse(raw); return Array.isArray(p) ? p : [String(raw)]; }
    catch { return [String(raw)]; }
};

// POST /api/permissions - add/update user
app.post('/api/permissions', requireAuth(), requireAdmin(), async (req, res) => {
    try {
        const { email, name, staff_name, staff_names, sale_channel, sale_channels, is_admin } = req.body;
        if (!email) return res.status(400).json({ success: false, error: 'Thiếu email' });
        const cleanEmail = String(email).toLowerCase().trim();
        // staff_names chỉ cập nhật khi client gửi (UI Phân quyền không còn map NV — lọc NV theo kênh từ đơn).
        const touchStaff = Array.isArray(staff_names) || staff_name !== undefined;
        let staffVal = null;
        if (Array.isArray(staff_names)) staffVal = staff_names.length ? JSON.stringify(staff_names) : null;
        else if (staff_name) staffVal = staff_name;
        // Nhiều kênh: sale_channels (mảng - mới) hoặc sale_channel (chuỗi - cũ). Lọc mã hợp lệ,
        // bỏ trùng; rỗng → NULL (không thuộc kênh nào).
        const rawChans = Array.isArray(sale_channels) ? sale_channels : (sale_channel ? [sale_channel] : []);
        const cleanChans = [...new Set(rawChans.map(c => String(c || '')).filter(c => SALE_CHANNELS.includes(c)))];
        const chanVal = cleanChans.length ? JSON.stringify(cleanChans) : null;
        if (touchStaff) {
            await db.query(
                `INSERT INTO deki_permissions (email, name, staff_name, sale_channel, is_admin) VALUES (?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE name = VALUES(name), staff_name = VALUES(staff_name), sale_channel = VALUES(sale_channel), is_admin = VALUES(is_admin)`,
                [cleanEmail, name || null, staffVal, chanVal, is_admin ? 1 : 0]
            );
        } else {
            await db.query(
                `INSERT INTO deki_permissions (email, name, sale_channel, is_admin) VALUES (?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE name = VALUES(name), sale_channel = VALUES(sale_channel), is_admin = VALUES(is_admin)`,
                [cleanEmail, name || null, chanVal, is_admin ? 1 : 0]
            );
        }
        clearSessionCache(); // để user nhìn thấy tên/quyền mới ngay
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// DELETE /api/permissions/:email - remove user
app.delete('/api/permissions/:email', requireAuth(), requireAdmin(), async (req, res) => {
    try {
        const email = String(req.params.email).toLowerCase().trim();
        // Không cho xóa chính mình
        if (email === req.user.email) {
            return res.status(400).json({ success: false, error: 'Không thể xóa chính mình' });
        }
        await db.query('DELETE FROM deki_permissions WHERE email = ?', [email]);
        clearSessionCache();
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// DELETE /api/customers - xóa toàn bộ data (chỉ admin)
app.delete('/api/customers', requireAuth(), async (req, res) => {
    if (!req.user.isDekiAdmin) {
        return res.status(403).json({ success: false, error: 'Chỉ admin được phép xóa' });
    }
    try {
        await db.query('DELETE FROM deki_orders');
        await db.query('DELETE FROM deki_customers');
        res.json({ success: true, message: 'Đã xóa toàn bộ data' });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// DELETE /api/orders?from=&to= - xóa đơn theo khoảng NGÀY ĐẶT (admin). Sau xóa: recompute tổng + bỏ khách không còn đơn.
app.delete('/api/orders', requireAuth(), async (req, res) => {
    if (!req.user.isDekiAdmin) {
        return res.status(403).json({ success: false, error: 'Chỉ admin được phép xóa' });
    }
    const from = (req.query.from || '').trim();
    const to = (req.query.to || '').trim();
    try {
        let result;
        if (from && to) {
            result = await db.query('DELETE FROM deki_orders WHERE DATE(order_date) BETWEEN ? AND ?', [from, to]);
        } else if (from) {
            result = await db.query('DELETE FROM deki_orders WHERE DATE(order_date) >= ?', [from]);
        } else if (to) {
            result = await db.query('DELETE FROM deki_orders WHERE DATE(order_date) <= ?', [to]);
        } else {
            result = await db.query('DELETE FROM deki_orders');
        }
        const deleted = (result && result.affectedRows) || 0;
        // Tính lại tổng đơn/doanh thu cho khách + xóa khách không còn đơn nào
        await db.query(`
            UPDATE deki_customers c
            LEFT JOIN (SELECT customer_id, COUNT(*) AS cnt, SUM(amount) AS total FROM deki_orders GROUP BY customer_id) o
              ON o.customer_id = c.id
            SET c.total_orders = COALESCE(o.cnt, 0), c.total_revenue = COALESCE(o.total, 0)
        `);
        await db.query('DELETE c FROM deki_customers c LEFT JOIN deki_orders o ON o.customer_id = c.id WHERE o.customer_id IS NULL');
        res.json({ success: true, deleted });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// ===== Partner API (server-to-server, auth bằng API key) =====
// Cho Zalo CRM tra thông tin khách + đơn theo SĐT. KHÔNG dùng session basso, không scope theo nhân viên.
// Phân quyền theo email (cho Zalo CRM lọc đơn theo nhân viên đang đăng nhập).
// Trả { scoped, isAdmin, staffNames }. scoped=false → không lọc (không truyền forEmail).
async function resolveStaffScope(email) {
    // forEmail có thể là DANH SÁCH email nối "," (Zalo CRM: email Deki gốc + phụ-trợ xem-thêm).
    // Gộp scope: nếu BẤT KỲ email nào là admin → thấy tất cả; còn lại union staff_name của các email.
    const emails = String(email || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
    if (!emails.length) return { scoped: false, isAdmin: false, staffNames: [] };
    const staffSet = new Set();
    for (const e of emails) {
        if (await isDekiAdmin(e)) return { scoped: true, isAdmin: true, staffNames: [] };
        const rows = await db.query('SELECT staff_name FROM deki_permissions WHERE email = ? LIMIT 1', [e]);
        if (rows.length && rows[0].staff_name) {
            try { const p = JSON.parse(rows[0].staff_name); (Array.isArray(p) ? p : [String(rows[0].staff_name)]).forEach((s) => staffSet.add(s)); }
            catch { staffSet.add(String(rows[0].staff_name)); }
        }
    }
    return { scoped: true, isAdmin: false, staffNames: [...staffSet] };
}

// GET /api/partner/customer-by-phone?phone=09xxxxxxxx[&forEmail=...]
// forEmail: lọc đơn theo nhân viên (giống phân quyền Deki). admin → tất cả; nhân viên → đơn employee IN staff_name;
// chưa map (không có quyền/không gắn nhân viên) → KHÔNG đơn nào. Tổng đơn/doanh thu tính lại theo đơn đã lọc.
app.get('/api/partner/customer-by-phone', requireApiKey(), async (req, res) => {
    try {
        const raw = String(req.query.phone || '').trim();
        const digits = raw.replace(/\D/g, '');
        if (digits.length < 8) {
            return res.status(400).json({ success: false, error: 'SĐT không hợp lệ' });
        }
        // Khớp theo 9 chữ số cuối (lõi số VN) → bỏ qua khác biệt 0/+84/khoảng trắng.
        const core = digits.slice(-9);
        const customers = await db.query(
            `SELECT id, name, phone, segment, total_orders, total_revenue
             FROM deki_customers WHERE REPLACE(REPLACE(phone,' ',''),'+','') LIKE CONCAT('%', ?) LIMIT 1`,
            [core]
        );
        if (customers.length === 0) {
            return res.json({ success: true, found: false, customer: null, orders: [] });
        }
        const c = customers[0];

        const scope = await resolveStaffScope(req.query.forEmail);
        // Nhân viên chưa map (không admin + không gắn nhân viên nào) → không trả đơn nào.
        const noOrders = scope.scoped && !scope.isAdmin && scope.staffNames.length === 0;

        let orders = [];
        if (!noOrders) {
            let orderSql = `SELECT order_code AS code, DATE_FORMAT(order_date, '%d-%m-%Y') AS date,
                                   website, brand, employee, amount
                            FROM deki_orders WHERE customer_id = ?`;
            const orderParams = [c.id];
            // Nhân viên thường → chỉ đơn mình duyệt (employee IN staff_names).
            if (scope.scoped && !scope.isAdmin) {
                orderSql += ` AND employee IN (${scope.staffNames.map(() => '?').join(',')})`;
                orderParams.push(...scope.staffNames);
            }
            orderSql += ` ORDER BY order_date DESC`;
            orders = await db.query(orderSql, orderParams);
        }
        orders = orders.map(o => ({ ...o, amount: Number(o.amount) || 0 }));

        // forEmail có → tổng tính lại theo đơn đã lọc (khớp danh sách hiển thị); không có → giữ tổng gốc của khách.
        const scopedTotals = !!String(req.query.forEmail || '').trim();
        const totalOrders = scopedTotals ? orders.length : (Number(c.total_orders) || 0);
        const totalRevenue = scopedTotals ? orders.reduce((s, o) => s + o.amount, 0) : (Number(c.total_revenue) || 0);

        res.json({
            success: true,
            found: true,
            customer: {
                id: c.id, name: c.name, phone: c.phone || '', segment: c.segment,
                totalOrders, totalRevenue,
            },
            orders,
        });
    } catch (e) {
        console.error('[api/partner/customer-by-phone] error:', e);
        res.status(500).json({ success: false, error: e.message });
    }
});

// POST /api/partner/segments-by-phones - tra phân nhóm + tổng đơn/doanh thu cho NHIỀU SĐT 1 lần.
// Body: { phones: ["09...", ...] } → { success, map: { "<phone gốc>": { segment, totalOrders, totalRevenue } } }
app.post('/api/partner/segments-by-phones', requireApiKey(), async (req, res) => {
    try {
        const phones = Array.isArray(req.body?.phones) ? req.body.phones : [];
        const coreOf = (p) => String(p || '').replace(/\D/g, '').slice(-9);
        const cores = [...new Set(phones.map(coreOf).filter(c => c.length >= 8))];
        if (cores.length === 0) return res.json({ success: true, map: {} });
        const placeholders = cores.map(() => '?').join(',');
        const rows = await db.query(
            `SELECT phone, segment, total_orders, total_revenue FROM deki_customers
             WHERE RIGHT(REPLACE(REPLACE(phone,' ',''),'+',''), 9) IN (${placeholders})`,
            cores
        );
        const byCore = new Map();
        for (const r of rows) byCore.set(coreOf(r.phone), r);
        const map = {};
        for (const p of phones) {
            const r = byCore.get(coreOf(p));
            if (r) map[p] = { segment: r.segment || '', totalOrders: Number(r.total_orders) || 0, totalRevenue: Number(r.total_revenue) || 0 };
        }
        res.json({ success: true, map });
    } catch (e) {
        console.error('[api/partner/segments-by-phones] error:', e);
        res.status(500).json({ success: false, error: e.message });
    }
});

// POST /api/partner/follow - thêm khách Follow (cho Zalo CRM). Không có session → owner_email lấy từ body.ownerEmail.
// Body giống POST /api/follow nội bộ: { name*, phone, nhom_khach, fb_link, nguon_khach, nganh_hang,
//   nhu_cau_website[], nhu_cau_sp, tinh_trang, ngay_lien_he, tags[], ghi_chu, ownerEmail }
app.post('/api/partner/follow', requireApiKey(), async (req, res) => {
    try {
        const b = req.body || {};
        if (!b.name) return res.status(400).json({ success: false, error: 'Thiếu tên khách hàng' });
        const tags = Array.isArray(b.tags) ? JSON.stringify(b.tags) : '[]';
        const websites = Array.isArray(b.nhu_cau_website) ? JSON.stringify(b.nhu_cau_website) : (b.nhu_cau_website || null);
        const sps = Array.isArray(b.nhu_cau_sp) ? JSON.stringify(b.nhu_cau_sp) : (b.nhu_cau_sp || null);
        const ownerEmail = String(b.ownerEmail || b.owner_email || '').trim().toLowerCase() || null;
        const result = await db.query(
            `INSERT INTO deki_follow_customers
             (name, phone, nhom_khach, fb_link, nguon_khach, nganh_hang, nhu_cau_website, nhu_cau_sp, tinh_trang, ngay_lien_he, tags, ghi_chu, owner_email)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            [b.name, b.phone || null, b.nhom_khach || null, b.fb_link || null, b.nguon_khach || null,
             b.nganh_hang || null, websites, sps,
             b.tinh_trang || null, b.ngay_lien_he || null, tags, b.ghi_chu || null, ownerEmail]
        );
        if (b.tinh_trang || b.ngay_lien_he) {
            await db.query(`INSERT INTO deki_follow_history (follow_id, tinh_trang, ngay_lien_he) VALUES (?,?,?)`,
                [result.insertId, b.tinh_trang || null, b.ngay_lien_he || null]);
        }
        res.json({ success: true, id: result.insertId });
    } catch (e) {
        console.error('[api/partner/follow] error:', e);
        res.status(500).json({ success: false, error: e.message });
    }
});

// GET /api/partner/follow-by-phone?phone= - khách Follow đã tồn tại (khớp 9 số cuối).
// Trả ĐỦ field (đã parse mảng) → Zalo CRM dùng để tránh trùng + prefill modal Sửa.
app.get('/api/partner/follow-by-phone', requireApiKey(), async (req, res) => {
    try {
        const core = String(req.query.phone || '').replace(/\D/g, '').slice(-9);
        if (core.length < 8) return res.json({ success: true, found: false, follow: null });
        // forEmail (Zalo CRM): chỉ trả follow do CHÍNH tài khoản đó tạo (owner_email) → tài khoản khác không thấy.
        // Không truyền forEmail → giữ hành vi cũ (follow mới nhất bất kể owner).
        const forEmail = String(req.query.forEmail || '').trim().toLowerCase();
        const params = [core];
        let ownerSql = '';
        if (forEmail) { ownerSql = ' AND LOWER(owner_email) = ?'; params.push(forEmail); }
        const rows = await db.query(
            `SELECT id, name, phone, nhom_khach, fb_link, nguon_khach, nganh_hang,
                    nhu_cau_website, nhu_cau_sp, tinh_trang,
                    DATE_FORMAT(ngay_lien_he, '%Y-%m-%d') AS ngay_lien_he, tags, ghi_chu, owner_email
             FROM deki_follow_customers
             WHERE RIGHT(REPLACE(REPLACE(phone,' ',''),'+',''), 9) = ?${ownerSql} ORDER BY id DESC LIMIT 1`, params);
        if (!rows.length) return res.json({ success: true, found: false, follow: null });
        const r = rows[0];
        const parseArr = (v) => { if (!v) return []; try { const p = JSON.parse(v); return Array.isArray(p) ? p : [String(v)]; } catch { return [String(v)]; } };
        const follow = {
            id: r.id, name: r.name, phone: r.phone || '', nhom_khach: r.nhom_khach || '',
            fb_link: r.fb_link || '', nguon_khach: r.nguon_khach || '', nganh_hang: r.nganh_hang || '',
            nhu_cau_website: parseArr(r.nhu_cau_website), nhu_cau_sp: parseArr(r.nhu_cau_sp),
            tinh_trang: r.tinh_trang || '', ngay_lien_he: r.ngay_lien_he || '',
            tags: parseArr(r.tags), ghi_chu: r.ghi_chu || '', owner_email: r.owner_email || '',
        };
        res.json({ success: true, found: true, follow });
    } catch (e) {
        console.error('[api/partner/follow-by-phone] error:', e);
        res.status(500).json({ success: false, error: e.message });
    }
});

// PUT /api/partner/follow/:id - sửa khách Follow (cho Zalo CRM). Update theo id, không đổi owner_email.
app.put('/api/partner/follow/:id', requireApiKey(), async (req, res) => {
    try {
        const id = Number(req.params.id);
        const b = req.body || {};
        if (!b.name) return res.status(400).json({ success: false, error: 'Thiếu tên khách hàng' });
        const old = await db.query(`SELECT tinh_trang, DATE_FORMAT(ngay_lien_he,'%Y-%m-%d') AS ngay_lien_he FROM deki_follow_customers WHERE id = ?`, [id]);
        if (old.length === 0) return res.status(404).json({ success: false, error: 'Không tìm thấy' });
        const tags = Array.isArray(b.tags) ? JSON.stringify(b.tags) : '[]';
        const websites = Array.isArray(b.nhu_cau_website) ? JSON.stringify(b.nhu_cau_website) : (b.nhu_cau_website || null);
        const sps = Array.isArray(b.nhu_cau_sp) ? JSON.stringify(b.nhu_cau_sp) : (b.nhu_cau_sp || null);
        await db.query(
            `UPDATE deki_follow_customers SET
             name=?, phone=?, nhom_khach=?, fb_link=?, nguon_khach=?, nganh_hang=?,
             nhu_cau_website=?, nhu_cau_sp=?, tinh_trang=?, ngay_lien_he=?, tags=?, ghi_chu=?
             WHERE id=?`,
            [b.name, b.phone || null, b.nhom_khach || null, b.fb_link || null, b.nguon_khach || null,
             b.nganh_hang || null, websites, sps,
             b.tinh_trang || null, b.ngay_lien_he || null, tags, b.ghi_chu || null, id]
        );
        const changed = (b.tinh_trang || '') !== (old[0].tinh_trang || '') ||
                        (b.ngay_lien_he || '') !== (old[0].ngay_lien_he || '');
        if (changed && (b.tinh_trang || b.ngay_lien_he)) {
            await db.query(`INSERT INTO deki_follow_history (follow_id, tinh_trang, ngay_lien_he) VALUES (?,?,?)`,
                [id, b.tinh_trang || null, b.ngay_lien_he || null]);
        }
        res.json({ success: true });
    } catch (e) {
        console.error('[api/partner/follow PUT] error:', e);
        res.status(500).json({ success: false, error: e.message });
    }
});

// GET /api/partner/follow-meta - tags + danh sách website (cho form Thêm khách ở Zalo CRM).
app.get('/api/partner/follow-meta', requireApiKey(), async (req, res) => {
    try {
        const tagRows = await db.query(`SELECT name FROM deki_follow_tags ORDER BY name`);
        const webRows = await db.query(
            `SELECT DISTINCT website FROM deki_orders WHERE website IS NOT NULL AND website <> '' AND website <> 'N/A' ORDER BY website`);
        res.json({ success: true, tags: tagRows.map(r => r.name), websites: webRows.map(r => r.website) });
    } catch (e) {
        console.error('[api/partner/follow-meta] error:', e);
        res.status(500).json({ success: false, error: e.message });
    }
});

// POST /api/partner/follow-tags - tạo tag mới (cho form Thêm khách ở Zalo CRM).
app.post('/api/partner/follow-tags', requireApiKey(), async (req, res) => {
    try {
        const name = String(req.body?.name || '').trim();
        if (!name) return res.status(400).json({ success: false, error: 'Thiếu tên tag' });
        await db.query(`INSERT IGNORE INTO deki_follow_tags (name) VALUES (?)`, [name]);
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// ===== ĐƠN HÀNG: danh sách đơn (như Excel) + lọc nhân viên/thời gian + phân trang =====
app.get('/api/orders', requireAuth(), async (req, res) => {
    try {
        const isAdmin = !!req.user.isDekiAdmin;
        const saleChannels = req.user.saleChannels || [];
        if (!isAdmin && saleChannels.length === 0) return res.json({ success: true, data: [], total: 0, page: 1, pageSize: 50 });

        // ===== "Khách mới": khách có đơn ĐẦU TIÊN trên TOÀN BỘ thời gian (mọi nhân viên) rơi vào
        // khoảng đang lọc. Không có range (Tất cả thời gian) → tính theo tháng gần nhất có dữ liệu.
        // VD: đơn đầu của khách ở tháng 6 → lọc tháng 6 = mới; lọc tháng 7 (khách quay lại) = cũ. =====
        let nwFrom, nwTo;
        if (req.query.from) {
            nwFrom = req.query.from; nwTo = req.query.to || '9999-12-31';
        } else {
            const mrow = await db.query(
                `SELECT DATE_FORMAT(MAX(order_date),'%Y-%m-01') AS f,
                        DATE_FORMAT(LAST_DAY(MAX(order_date)),'%Y-%m-%d') AS t
                 FROM deki_orders`);
            nwFrom = mrow[0]?.f || '9999-01-01';
            nwTo = mrow[0]?.t || '9999-01-01';
        }
        // Tập customer_id khách mới (đơn đầu tiên toàn thời gian nằm trong [nwFrom, nwTo])
        const newSubSql = `SELECT customer_id FROM deki_orders GROUP BY customer_id HAVING MIN(order_date) BETWEEN ? AND ?`;
        const newSubParams = [nwFrom, nwTo];

        const where = [], params = [];
        if (isAdmin) {
            if (req.query.employee) { where.push('o.employee = ?'); params.push(req.query.employee); }
        } else {
            // Non-admin: chỉ thấy đơn thuộc KÊNH SALE được phân cho tài khoản (không theo NV duyệt đơn).
            where.push(`o.sale_channel IN (${saleChannels.map(() => '?').join(',')})`); params.push(...saleChannels);
        }
        if (req.query.from) { where.push('o.order_date >= ?'); params.push(req.query.from); }
        if (req.query.to) { where.push('o.order_date <= ?'); params.push(req.query.to); }
        if (req.query.brand) { where.push('o.brand = ?'); params.push(req.query.brand); }
        if (req.query.saleChannel) { where.push('o.sale_channel = ?'); params.push(req.query.saleChannel); }
        if (req.query.segment === '__new__') {
            // Lọc "Khách mới": chỉ đơn của khách mới, KHÔNG lọc theo segment thật.
            where.push(`c.id IN (${newSubSql})`); params.push(...newSubParams);
        } else if (req.query.segment) {
            where.push('c.segment = ?'); params.push(req.query.segment);
        }
        if (req.query.q) {
            const term = `%${String(req.query.q).trim()}%`;
            where.push('(c.name LIKE ? OR c.phone LIKE ? OR o.order_code LIKE ?)');
            params.push(term, term, term);
        }
        const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

        const page = Math.max(1, parseInt(req.query.page) || 1);
        const pageSize = Math.min(200, Math.max(1, parseInt(req.query.pageSize) || 50));
        const offset = (page - 1) * pageSize;

        // COUNT + SUM doanh thu theo bộ lọc hiện tại (toàn bộ, không chỉ trang). Join customers để lọc theo segment.
        const totalRow = await db.query(`SELECT COUNT(*) AS cnt, COALESCE(SUM(o.amount),0) AS revenue FROM deki_orders o JOIN deki_customers c ON c.id = o.customer_id ${whereSql}`, params);
        const total = Number(totalRow[0]?.cnt) || 0;
        const totalRevenue = Number(totalRow[0]?.revenue) || 0;

        // LIMIT/OFFSET inline (đã validate là số nguyên → an toàn)
        const rows = await db.query(
            `SELECT DATE_FORMAT(o.order_date,'%d-%m-%Y') AS date, o.order_code AS code,
                    c.name AS customer, c.phone AS phone, c.segment AS segment,
                    o.brand, o.employee, o.website, o.sale_channel,
                    o.ty_gia, o.ship_quoc_te, o.phu_thu, o.giam_gia, o.ly_do_giam_gia, o.amount,
                    (c.id IN (${newSubSql})) AS isNew
             FROM deki_orders o JOIN deki_customers c ON c.id = o.customer_id
             ${whereSql} ORDER BY o.order_date DESC, o.id DESC
             LIMIT ${pageSize} OFFSET ${offset}`,
            [...newSubParams, ...params]
        );
        res.json({
            success: true,
            data: rows.map(r => ({
                ...r,
                ty_gia: Number(r.ty_gia) || 0,
                ship_quoc_te: Number(r.ship_quoc_te) || 0,
                phu_thu: Number(r.phu_thu) || 0,
                giam_gia: Number(r.giam_gia) || 0,
                amount: Number(r.amount) || 0,
                isNew: Number(r.isNew) ? 1 : 0
            })),
            total, totalRevenue, page, pageSize
        });
    } catch (e) {
        console.error('[api/orders] error:', e);
        res.status(500).json({ success: false, error: e.message });
    }
});

// ===== Basso: tra link đơn hàng theo mã (mã đơn → id nội bộ trang basso.vn) =====
// Auth 2 lớp: X-Partner-Api-Key + Bearer token từ /partner/login (cache, tự re-login khi 401).
const BASSO = {
    url: (process.env.BASSO_API_URL || '').replace(/\/+$/, ''),
    key: process.env.BASSO_API_KEY || '',
    email: process.env.BASSO_EMAIL || '',
    pass: process.env.BASSO_PASS || ''
};
let bassoToken = null;
async function bassoLogin() {
    const body = new URLSearchParams({ email: BASSO.email, pass: BASSO.pass }).toString();
    const res = await fetch(`${BASSO.url}/partner/login`, {
        method: 'POST',
        headers: { 'X-Partner-Api-Key': BASSO.key, 'Content-Type': 'application/x-www-form-urlencoded' },
        body
    });
    const data = await res.json().catch(() => null);
    const token = data?.data?.access_token;
    if (!token) throw new Error('Basso login failed');
    bassoToken = token;
    return token;
}

// Với các SĐT bắt đầu "00": hỏi Basso findCustomerByPhone. Số nào Basso KHÔNG có đúng (found:false
// hoặc phone trả về khác) → map về "09" (bỏ số 0 đầu dư). Số "00" có thật trên Basso → giữ nguyên.
// Trả Map(original -> "09"). Chưa cấu hình Basso hoặc lỗi → Map rỗng (không đổi gì, giữ như file).
async function resolveZeroZeroPhones(phones) {
    const map = new Map();
    const uniq = [...new Set((phones || []).filter(p => /^00/.test(String(p).replace(/\D/g, ''))))];
    if (!uniq.length || !BASSO.url || !BASSO.key || !BASSO.email || !BASSO.pass) return map;
    let token;
    try { token = bassoToken || (await bassoLogin()); } catch { return map; }
    for (const p of uniq) {
        try {
            const call = (tk) => fetch(`${BASSO.url}/partner/findCustomerByPhone?phone=${encodeURIComponent(p)}`,
                { headers: { 'X-Partner-Api-Key': BASSO.key, Authorization: `Bearer ${tk}` } });
            let r = await call(token);
            if (r.status === 401 || r.status === 403) { token = await bassoLogin(); r = await call(token); }
            const d = await r.json().catch(() => null);
            const okExact = d?.data?.found === true && String(d?.data?.customer?.phone) === String(p);
            if (!okExact) map.set(p, '0' + String(p).replace(/\D/g, '').replace(/^0+/, ''));
        } catch { /* lỗi mạng → bỏ qua số này, giữ nguyên */ }
    }
    return map;
}

// GET /api/orders/order-link?code=BSxxx → { url } để mở trang chi tiết đơn trên basso.vn
app.get('/api/orders/order-link', requireAuth(), async (req, res) => {
    const code = String(req.query.code || '').trim();
    if (!code) return res.status(400).json({ success: false, error: 'Thiếu mã đơn' });
    if (!BASSO.url || !BASSO.key || !BASSO.email || !BASSO.pass) {
        return res.status(400).json({ success: false, error: 'Chưa cấu hình Basso API (BASSO_API_URL/KEY/EMAIL/PASS)' });
    }
    try {
        const fetchOrder = (token) =>
            fetch(`${BASSO.url}/partner/getOrderByCode?order_code=${encodeURIComponent(code)}`, {
                headers: { 'X-Partner-Api-Key': BASSO.key, Authorization: `Bearer ${token}` }
            });
        let token = bassoToken || (await bassoLogin());
        let r = await fetchOrder(token);
        if (r.status === 401 || r.status === 403) { token = await bassoLogin(); r = await fetchOrder(token); }
        const data = await r.json().catch(() => null);
        const id = data?.data?.order?.id;
        if (!id) return res.status(404).json({ success: false, error: 'Không tìm thấy đơn trên Basso' });
        res.json({ success: true, id, url: `${BASSO.url}/hethong/basso/customer_order/detail/${id}` });
    } catch (e) {
        console.error('[basso] order-link failed:', e.message);
        res.status(500).json({ success: false, error: 'Tra cứu đơn thất bại' });
    }
});

// GET /api/orders/customer-link?phone=09xxx → { url } mở trang chi tiết khách trên basso.vn
// Tra findCustomerByPhone (Partner API) → data.customer.id (users.id) → /hethong/management/customer/detail/<id>
app.get('/api/orders/customer-link', requireAuth(), async (req, res) => {
    const phone = String(req.query.phone || '').trim();
    if (!phone) return res.status(400).json({ success: false, error: 'Khách chưa có số điện thoại' });
    if (!BASSO.url || !BASSO.key || !BASSO.email || !BASSO.pass) {
        return res.status(400).json({ success: false, error: 'Chưa cấu hình Basso API (BASSO_API_URL/KEY/EMAIL/PASS)' });
    }
    try {
        const fetchCust = (token) =>
            fetch(`${BASSO.url}/partner/findCustomerByPhone?phone=${encodeURIComponent(phone)}`, {
                headers: { 'X-Partner-Api-Key': BASSO.key, Authorization: `Bearer ${token}` }
            });
        let token = bassoToken || (await bassoLogin());
        let r = await fetchCust(token);
        if (r.status === 401 || r.status === 403) { token = await bassoLogin(); r = await fetchCust(token); }
        const data = await r.json().catch(() => null);
        const id = data?.data?.customer?.id;
        if (!id) return res.status(404).json({ success: false, error: 'Không tìm thấy khách trên Basso' });
        res.json({ success: true, id, url: `${BASSO.url}/hethong/management/customer/detail/${id}` });
    } catch (e) {
        console.error('[basso] customer-link failed:', e.message);
        res.status(500).json({ success: false, error: 'Tra cứu khách thất bại' });
    }
});

// ===== CÔNG VIỆC: Follow khách =====

// GET /api/follow - list follow customers (kèm tags, history, cờ "đã mua hàng")
app.get('/api/follow', requireAuth(), async (req, res) => {
    try {
        // Scope theo email: user chỉ thấy bản ghi mình tạo; admin thấy tất cả.
        const isAdmin = !!req.user.isDekiAdmin;
        let scopeSql = '';
        let scopeParams = [];
        if (!isAdmin) {
            const list = await channelOwnerScope(req.user);
            scopeSql = `WHERE owner_email IN (${list.map(() => '?').join(',')})`;
            scopeParams = list;
        }
        const rows = await db.query(`SELECT * FROM deki_follow_customers ${scopeSql} ORDER BY ngay_lien_he DESC, id DESC`, scopeParams);
        const histories = await db.query(`SELECT follow_id, tinh_trang, DATE_FORMAT(ngay_lien_he, '%Y-%m-%d') AS ngay_lien_he, created_at
                                          FROM deki_follow_history ORDER BY created_at DESC`);
        const histByFollow = new Map();
        for (const h of histories) {
            const arr = histByFollow.get(h.follow_id) || [];
            arr.push({ tinh_trang: h.tinh_trang, ngay_lien_he: h.ngay_lien_he, created_at: h.created_at });
            histByFollow.set(h.follow_id, arr);
        }

        // Map SĐT (9 số cuối) → có trong đơn hàng?
        const boughtCores = new Set(
            (await db.query(`SELECT RIGHT(REPLACE(REPLACE(phone,' ',''),'+',''), 9) AS core FROM deki_customers WHERE phone <> ''`))
                .map(r => r.core).filter(c => c && c.length >= 8)
        );

        const data = rows.map(r => {
            const core = String(r.phone || '').replace(/\D/g, '').slice(-9);
            const bought = core.length >= 8 && boughtCores.has(core);
            let tags = [];
            try { tags = r.tags ? JSON.parse(r.tags) : []; } catch { tags = []; }
            // nhu_cau_website + nhu_cau_sp: JSON array; fallback nếu là chuỗi đơn cũ
            const parseArr = (raw) => {
                if (!raw) return [];
                try { const p = JSON.parse(raw); return Array.isArray(p) ? p : [String(raw)]; }
                catch { return [String(raw)]; }
            };
            const websites = parseArr(r.nhu_cau_website);
            const sps = parseArr(r.nhu_cau_sp);
            return {
                id: r.id, name: r.name, phone: r.phone || '', nhom_khach: r.nhom_khach || '',
                fb_link: r.fb_link || '', nguon_khach: r.nguon_khach || '', nganh_hang: r.nganh_hang || '',
                nhu_cau_website: websites, nhu_cau_sp: sps,
                tinh_trang: bought ? 'Đã mua hàng' : (r.tinh_trang || ''),
                bought,
                ngay_lien_he: r.ngay_lien_he ? new Date(r.ngay_lien_he).toISOString().slice(0, 10) : '',
                tags, ghi_chu: r.ghi_chu || '',
                owner_email: r.owner_email || '',
                history: histByFollow.get(r.id) || []
            };
        });
        res.json({ success: true, data });
    } catch (e) {
        console.error('[api/follow] error:', e);
        res.status(500).json({ success: false, error: e.message });
    }
});

// POST /api/follow - thêm khách follow
app.post('/api/follow', requireAuth(), async (req, res) => {
    try {
        const b = req.body || {};
        if (!b.name) return res.status(400).json({ success: false, error: 'Thiếu tên khách hàng' });
        const tags = Array.isArray(b.tags) ? JSON.stringify(b.tags) : '[]';
        const websites = Array.isArray(b.nhu_cau_website) ? JSON.stringify(b.nhu_cau_website) : (b.nhu_cau_website || null);
        const sps = Array.isArray(b.nhu_cau_sp) ? JSON.stringify(b.nhu_cau_sp) : (b.nhu_cau_sp || null);
        const result = await db.query(
            `INSERT INTO deki_follow_customers
             (name, phone, nhom_khach, fb_link, nguon_khach, nganh_hang, nhu_cau_website, nhu_cau_sp, tinh_trang, ngay_lien_he, tags, ghi_chu, owner_email)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            [b.name, b.phone || null, b.nhom_khach || null, b.fb_link || null, b.nguon_khach || null,
             b.nganh_hang || null, websites, sps,
             b.tinh_trang || null, b.ngay_lien_he || null, tags, b.ghi_chu || null, req.user.email]
        );
        // Ghi history nếu có tình trạng / ngày liên hệ
        if (b.tinh_trang || b.ngay_lien_he) {
            await db.query(`INSERT INTO deki_follow_history (follow_id, tinh_trang, ngay_lien_he) VALUES (?,?,?)`,
                [result.insertId, b.tinh_trang || null, b.ngay_lien_he || null]);
        }
        res.json({ success: true, id: result.insertId });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// PUT /api/follow/:id - cập nhật
app.put('/api/follow/:id', requireAuth(), async (req, res) => {
    try {
        const id = Number(req.params.id);
        const b = req.body || {};
        // Lấy bản ghi cũ để biết tình trạng/ngày có đổi không
        const old = await db.query(`SELECT tinh_trang, owner_email, DATE_FORMAT(ngay_lien_he,'%Y-%m-%d') AS ngay_lien_he FROM deki_follow_customers WHERE id = ?`, [id]);
        if (old.length === 0) return res.status(404).json({ success: false, error: 'Không tìm thấy' });
        // User thường sửa được bản ghi của mình + tài khoản chung kênh sale
        if (!req.user.isDekiAdmin && old[0].owner_email) {
            const list = await channelOwnerScope(req.user);
            const owner = String(old[0].owner_email).toLowerCase();
            if (!list.map(e => String(e).toLowerCase()).includes(owner)) {
                return res.status(403).json({ success: false, error: 'Không có quyền sửa bản ghi này' });
            }
        }
        const tags = Array.isArray(b.tags) ? JSON.stringify(b.tags) : '[]';
        const websites = Array.isArray(b.nhu_cau_website) ? JSON.stringify(b.nhu_cau_website) : (b.nhu_cau_website || null);
        const sps = Array.isArray(b.nhu_cau_sp) ? JSON.stringify(b.nhu_cau_sp) : (b.nhu_cau_sp || null);
        await db.query(
            `UPDATE deki_follow_customers SET
             name=?, phone=?, nhom_khach=?, fb_link=?, nguon_khach=?, nganh_hang=?,
             nhu_cau_website=?, nhu_cau_sp=?, tinh_trang=?, ngay_lien_he=?, tags=?, ghi_chu=?
             WHERE id=?`,
            [b.name, b.phone || null, b.nhom_khach || null, b.fb_link || null, b.nguon_khach || null,
             b.nganh_hang || null, websites, sps,
             b.tinh_trang || null, b.ngay_lien_he || null, tags, b.ghi_chu || null, id]
        );
        // Ghi history nếu tình trạng HOẶC ngày liên hệ thay đổi
        const changed = (b.tinh_trang || '') !== (old[0].tinh_trang || '') ||
                        (b.ngay_lien_he || '') !== (old[0].ngay_lien_he || '');
        if (changed && (b.tinh_trang || b.ngay_lien_he)) {
            await db.query(`INSERT INTO deki_follow_history (follow_id, tinh_trang, ngay_lien_he) VALUES (?,?,?)`,
                [id, b.tinh_trang || null, b.ngay_lien_he || null]);
        }
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// DELETE /api/follow/:id
app.delete('/api/follow/:id', requireAuth(), async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (req.user.isDekiAdmin) {
            await db.query(`DELETE FROM deki_follow_customers WHERE id = ?`, [id]);
        } else {
            const list = await channelOwnerScope(req.user);
            await db.query(
                `DELETE FROM deki_follow_customers WHERE id = ? AND owner_email IN (${list.map(() => '?').join(',')})`,
                [id, ...list]
            );
        }
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// GET /api/follow-tags - danh sách tag
app.get('/api/follow-tags', requireAuth(), async (req, res) => {
    try {
        const rows = await db.query(`SELECT name FROM deki_follow_tags ORDER BY name`);
        res.json({ success: true, data: rows.map(r => r.name) });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// POST /api/follow-tags - tạo tag mới
app.post('/api/follow-tags', requireAuth(), async (req, res) => {
    try {
        const name = String(req.body?.name || '').trim();
        if (!name) return res.status(400).json({ success: false, error: 'Thiếu tên tag' });
        await db.query(`INSERT IGNORE INTO deki_follow_tags (name) VALUES (?)`, [name]);
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// DELETE /api/follow-tags/:name - xóa tag (admin only)
app.delete('/api/follow-tags/:name', requireAuth(), async (req, res) => {
    try {
        if (!req.user.isDekiAdmin) return res.status(403).json({ success: false, error: 'Admin only' });
        const name = decodeURIComponent(req.params.name);
        await db.query(`DELETE FROM deki_follow_tags WHERE name = ?`, [name]);
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// POST /api/follow-tags/delete - xóa tag qua POST (fallback cho proxy blocks DELETE)
app.post('/api/follow-tags/delete', requireAuth(), async (req, res) => {
    try {
        if (!req.user.isDekiAdmin) return res.status(403).json({ success: false, error: 'Admin only' });
        const name = String(req.body?.name || '').trim();
        if (!name) return res.status(400).json({ success: false, error: 'Thiếu tên tag' });
        await db.query(`DELETE FROM deki_follow_tags WHERE name = ?`, [name]);
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// ===== CÔNG VIỆC: Bàn giao =====

// Email cùng nhóm kênh sale với user: chính mình + mọi tài khoản có CHUNG ≥1 kênh.
// Chưa set kênh → chỉ mình. Dùng cho Follow + Bàn giao (non-admin).
async function channelOwnerScope(user) {
    const mine = user.saleChannels || [];
    const emails = new Set([user.email]);
    if (mine.length) {
        const perms = await db.query('SELECT email, sale_channel FROM deki_permissions WHERE sale_channel IS NOT NULL');
        perms.forEach(p => {
            if (parseChannels(p.sale_channel).some(c => mine.includes(c))) emails.add(p.email);
        });
    }
    return [...emails];
}
const handoverOwnerScope = channelOwnerScope;

// GET /api/handover - list (filters: from, to, task, tinh_trang, nguoi_lam)
app.get('/api/handover', requireAuth(), async (req, res) => {
    try {
        const where = [], params = [];
        if (req.query.from) { where.push('ngay_thang >= ?'); params.push(req.query.from); }
        if (req.query.to) { where.push('ngay_thang <= ?'); params.push(req.query.to); }
        if (req.query.task) { where.push('task = ?'); params.push(req.query.task); }
        if (req.query.tinh_trang) { where.push('tinh_trang = ?'); params.push(req.query.tinh_trang); }
        if (req.query.nguoi_lam) { where.push('nguoi_lam = ?'); params.push(req.query.nguoi_lam); }
        // Scope: admin thấy tất cả; user thường thấy việc của mình + của tài khoản chung kênh sale.
        if (!req.user.isDekiAdmin) {
            const list = await handoverOwnerScope(req.user);
            where.push(`owner_email IN (${list.map(() => '?').join(',')})`);
            params.push(...list);
        }
        const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
        const rows = await db.query(
            `SELECT id, DATE_FORMAT(ngay_thang,'%Y-%m-%d') AS ngay_thang, task, cong_viec, tinh_trang, nguoi_lam, ghi_chu, owner_email,
                    (SELECT name FROM deki_permissions WHERE email = deki_handover_tasks.owner_email) AS owner_name
             FROM deki_handover_tasks ${whereSql} ORDER BY ngay_thang DESC, id DESC`,
            params
        );
        res.json({ success: true, data: rows });
    } catch (e) {
        console.error('[api/handover] error:', e);
        res.status(500).json({ success: false, error: e.message });
    }
});

// POST /api/handover
app.post('/api/handover', requireAuth(), async (req, res) => {
    try {
        const b = req.body || {};
        const result = await db.query(
            `INSERT INTO deki_handover_tasks (ngay_thang, task, cong_viec, tinh_trang, nguoi_lam, ghi_chu, owner_email)
             VALUES (?,?,?,?,?,?,?)`,
            [b.ngay_thang || null, b.task || null, b.cong_viec || null,
             b.tinh_trang || 'pending', b.nguoi_lam || null, b.ghi_chu || null, req.user.email]
        );
        res.json({ success: true, id: result.insertId });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// PUT /api/handover/:id
app.put('/api/handover/:id', requireAuth(), async (req, res) => {
    try {
        const b = req.body || {};
        const id = Number(req.params.id);
        // Non-admin sửa được việc của mình + của tài khoản chung kênh sale.
        let ownerCond = '', extraParams = [];
        if (!req.user.isDekiAdmin) {
            const list = await handoverOwnerScope(req.user);
            ownerCond = ` AND owner_email IN (${list.map(() => '?').join(',')})`;
            extraParams = list;
        }
        await db.query(
            `UPDATE deki_handover_tasks SET ngay_thang=?, task=?, cong_viec=?, tinh_trang=?, nguoi_lam=?, ghi_chu=? WHERE id=?${ownerCond}`,
            [b.ngay_thang || null, b.task || null, b.cong_viec || null,
             b.tinh_trang || 'pending', b.nguoi_lam || null, b.ghi_chu || null, id, ...extraParams]
        );
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// DELETE /api/handover/:id
app.delete('/api/handover/:id', requireAuth(), async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (req.user.isDekiAdmin) {
            await db.query(`DELETE FROM deki_handover_tasks WHERE id = ?`, [id]);
        } else {
            // Non-admin xóa được việc của mình + của tài khoản chung kênh sale.
            const list = await handoverOwnerScope(req.user);
            await db.query(
                `DELETE FROM deki_handover_tasks WHERE id = ? AND owner_email IN (${list.map(() => '?').join(',')})`,
                [id, ...list]
            );
        }
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

// Favicon: trả icon Deki (tránh SPA fallback trả index.html cho /favicon.ico)
app.get('/favicon.ico', (req, res) => {
    res.set('Cache-Control', 'public, max-age=604800');
    res.sendFile(path.join(ROOT_DIR, 'favicon-32.png'));
});

// SPA fallback: gửi index.html cho mọi route không match (trừ /api)
app.get(/^(?!\/api|\/health).*/, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.sendFile(path.join(ROOT_DIR, 'index.html'));
});

// Start: chạy migrations rồi mới listen
(async () => {
    try {
        await runMigrations();
    } catch (e) {
        console.error('[startup] Migration failed, server vẫn start nhưng API có thể lỗi:', e.message);
    }
    app.listen(PORT, () => {
        console.log(`Deki server listening on port ${PORT}`);
    });
})();
