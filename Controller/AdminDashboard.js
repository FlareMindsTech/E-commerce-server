import Order from "../Models/Order.js";
import OrderItem from "../Models/OrderItem.js";
import Product from "../Models/Product.js";
import User from "../Models/User.js";
import Payment from "../Models/Payment.js";
import { handleControllerError } from "../Utils/validation.js";

const EXCLUDED_REVENUE_STATUSES = ["pending_payment", "pending", "cancelled", "expired", "refunded"];

function resolveDateRange(query = {}) {
  const range = String(query.range || query.period || "all").toLowerCase();
  const now = new Date();
  let start = null;
  let end = null;

  if (range === "today") {
    start = new Date(now);
    start.setHours(0, 0, 0, 0);
    end = now;
  } else if (range === "7d") {
    start = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    end = now;
  } else if (range === "30d") {
    start = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    end = now;
  } else if (range === "this_month") {
    start = new Date(now.getFullYear(), now.getMonth(), 1);
    end = now;
  } else if (range === "this_year") {
    start = new Date(now.getFullYear(), 0, 1);
    end = now;
  } else if (range === "custom" || query.startDate || query.endDate) {
    if (query.startDate) {
      const parsedStart = new Date(query.startDate);
      if (!Number.isNaN(parsedStart.getTime())) start = parsedStart;
    }
    if (query.endDate) {
      const parsedEnd = new Date(query.endDate);
      if (!Number.isNaN(parsedEnd.getTime())) end = parsedEnd;
    }
  }

  if (!start && !end) return null;
  const createdAt = {};
  if (start) createdAt.$gte = start;
  if (end) createdAt.$lte = end;
  return createdAt;
}

// GET /api/admin/dashboard/summary
export const getDashboardSummary = async (req, res) => {
  try {
    const createdAtFilter = resolveDateRange(req.query);
    const orderMatch = createdAtFilter ? { createdAt: createdAtFilter } : {};

    const [
      statusStats,
      revenueStats,
      districtStats,
      recentOrdersRaw,
      totalCustomers,
      totalProducts,
      monthlySeries,
    ] = await Promise.all([
      Order.aggregate([
        { $match: orderMatch },
        {
          $group: {
            _id: "$status",
            count: { $sum: 1 },
            grossAmount: { $sum: { $ifNull: ["$total_amount", 0] } },
          },
        },
      ]),
      Order.aggregate([
        {
          $match: {
            ...orderMatch,
            status: { $nin: EXCLUDED_REVENUE_STATUSES },
          },
        },
        {
          $group: {
            _id: null,
            totalRevenue: {
              $sum: {
                $max: [
                  0,
                  {
                    $subtract: [
                      { $ifNull: ["$total_amount", 0] },
                      { $ifNull: ["$refundedAmount", 0] },
                    ],
                  },
                ],
              },
            },
            paidOrders: { $sum: 1 },
            totalDiscount: { $sum: { $ifNull: ["$couponDiscount", 0] } },
            totalRefunded: { $sum: { $ifNull: ["$refundedAmount", 0] } },
          },
        },
      ]),
      Order.aggregate([
        {
          $match: {
            ...orderMatch,
            status: { $nin: EXCLUDED_REVENUE_STATUSES },
          },
        },
        {
          $group: {
            _id: {
              $ifNull: ["$shippingAddress.city", "Other Districts"],
            },
            count: { $sum: 1 },
            amount: {
              $sum: {
                $max: [
                  0,
                  {
                    $subtract: [
                      { $ifNull: ["$total_amount", 0] },
                      { $ifNull: ["$refundedAmount", 0] },
                    ],
                  },
                ],
              },
            },
          },
        },
        { $sort: { amount: -1 } },
        { $limit: 15 },
      ]),
      Order.find(orderMatch)
        .select("shippingAddress total_amount refundedAmount status createdAt user")
        .populate("user", "firstName lastName email")
        .sort({ createdAt: -1 })
        .limit(10)
        .lean(),
      User.countDocuments({ isActive: { $ne: false } }),
      Product.countDocuments({ isActive: { $ne: false } }),
      Order.aggregate([
        {
          $match: {
            ...orderMatch,
            status: { $nin: EXCLUDED_REVENUE_STATUSES },
          },
        },
        {
          $group: {
            _id: { month: { $month: "$createdAt" } },
            revenue: {
              $sum: {
                $max: [
                  0,
                  {
                    $subtract: [
                      { $ifNull: ["$total_amount", 0] },
                      { $ifNull: ["$refundedAmount", 0] },
                    ],
                  },
                ],
              },
            },
            orders: { $sum: 1 },
          },
        },
        { $sort: { "_id.month": 1 } },
      ]),
    ]);

    const statusCounts = {};
    let totalOrders = 0;
    for (const row of statusStats || []) {
      statusCounts[row._id || "unknown"] = row.count;
      totalOrders += row.count;
    }

    const revRow = revenueStats?.[0] || {};
    const totalRevenue = Number((revRow.totalRevenue || 0).toFixed(2));
    const paidOrders = revRow.paidOrders || 0;
    const avgOrderValue = paidOrders > 0 ? Number((totalRevenue / paidOrders).toFixed(2)) : 0;

    const monthlyRevenue = Array(12).fill(0);
    const monthlyOrderCounts = Array(12).fill(0);
    for (const m of monthlySeries || []) {
      const idx = (m._id?.month || 1) - 1;
      if (idx >= 0 && idx < 12) {
        monthlyRevenue[idx] = Number((m.revenue || 0).toFixed(2));
        monthlyOrderCounts[idx] = m.orders || 0;
      }
    }

    const recentOrders = (recentOrdersRaw || []).map((o) => {
      const addr = o.shippingAddress || {};
      const displayAddress =
        addr.street ||
        `${addr.city || ""} ${addr.state || ""} ${addr.pincode || ""}`.trim() ||
        "No address provided";
      return {
        id: o._id,
        _id: o._id,
        address: displayAddress,
        district: addr.city || "Other Districts",
        amount: Math.max(0, Number(o.total_amount || 0) - Number(o.refundedAmount || 0)),
        status: o.status,
        createdAt: o.createdAt,
        customerName: o.user
          ? `${o.user.firstName || ""} ${o.user.lastName || ""}`.trim() || o.user.email
          : "Customer",
      };
    });

    const districts = (districtStats || []).map((d) => ({
      district: d._id || "Other Districts",
      count: d.count || 0,
      amount: Number((d.amount || 0).toFixed(2)),
    }));

    res.json({
      success: true,
      summary: {
        totalRevenue,
        totalOrders,
        paidOrders,
        avgOrderValue,
        totalDiscount: Number((revRow.totalDiscount || 0).toFixed(2)),
        totalRefunded: Number((revRow.totalRefunded || 0).toFixed(2)),
        totalCustomers,
        totalProducts,
        statusCounts,
        monthlyRevenue,
        monthlyOrderCounts,
        districts,
        recentOrders,
      },
    });
  } catch (error) {
    return handleControllerError(res, error, "Admin Dashboard Summary Error");
  }
};

// GET /api/admin/dashboard/revenue
export const getDashboardRevenue = async (req, res) => {
  try {
    const createdAtFilter = resolveDateRange(req.query);
    const match = createdAtFilter ? { createdAt: createdAtFilter } : {};

    const [dailySeries, paymentBreakdown] = await Promise.all([
      Order.aggregate([
        {
          $match: {
            ...match,
            status: { $nin: EXCLUDED_REVENUE_STATUSES },
          },
        },
        {
          $group: {
            _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
            revenue: {
              $sum: {
                $max: [
                  0,
                  {
                    $subtract: [
                      { $ifNull: ["$total_amount", 0] },
                      { $ifNull: ["$refundedAmount", 0] },
                    ],
                  },
                ],
              },
            },
            orders: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
      ]),
      Payment.aggregate([
        { $match: match },
        {
          $group: {
            _id: "$status",
            count: { $sum: 1 },
            amount: { $sum: { $ifNull: ["$amount", 0] } },
            refundedAmount: { $sum: { $ifNull: ["$refundedAmount", 0] } },
          },
        },
      ]),
    ]);

    res.json({
      success: true,
      dailyRevenue: (dailySeries || []).map((d) => ({
        date: d._id,
        revenue: Number((d.revenue || 0).toFixed(2)),
        orders: d.orders || 0,
      })),
      paymentBreakdown,
    });
  } catch (error) {
    return handleControllerError(res, error, "Admin Dashboard Revenue Error");
  }
};

// GET /api/admin/dashboard/orders
export const getDashboardOrders = async (req, res) => {
  try {
    const createdAtFilter = resolveDateRange(req.query);
    const match = createdAtFilter ? { createdAt: createdAtFilter } : {};

    const [byStatus, byShipmentStatus] = await Promise.all([
      Order.aggregate([
        { $match: match },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]),
      Order.aggregate([
        { $match: match },
        { $group: { _id: "$shipmentStatus", count: { $sum: 1 } } },
      ]),
    ]);

    res.json({
      success: true,
      byStatus,
      byShipmentStatus,
    });
  } catch (error) {
    return handleControllerError(res, error, "Admin Dashboard Orders Error");
  }
};

// GET /api/admin/dashboard/products
export const getDashboardProducts = async (req, res) => {
  try {
    const createdAtFilter = resolveDateRange(req.query);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit || "10", 10) || 10));

    const orderMatch = {
      status: { $nin: EXCLUDED_REVENUE_STATUSES },
      ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
    };

    const topProducts = await OrderItem.aggregate([
      {
        $lookup: {
          from: "orders",
          localField: "order",
          foreignField: "_id",
          as: "orderDoc",
        },
      },
      { $unwind: "$orderDoc" },
      {
        $match: {
          "orderDoc.status": { $nin: EXCLUDED_REVENUE_STATUSES },
          ...(createdAtFilter ? { "orderDoc.createdAt": createdAtFilter } : {}),
        },
      },
      {
        $group: {
          _id: "$product",
          name: { $first: "$productName" },
          sku: { $first: "$sku" },
          unitsSold: { $sum: { $ifNull: ["$quantity", 0] } },
          revenue: {
            $sum: {
              $max: [
                0,
                {
                  $subtract: [
                    {
                      $multiply: [
                        { $ifNull: ["$price", 0] },
                        { $ifNull: ["$quantity", 1] },
                      ],
                    },
                    { $ifNull: ["$discount", 0] },
                  ],
                },
              ],
            },
          },
        },
      },
      { $sort: { revenue: -1 } },
      { $limit: limit },
    ]);

    res.json({
      success: true,
      products: (topProducts || []).map((p) => ({
        productId: p._id,
        name: p.name || "Unknown Product",
        sku: p.sku || "",
        count: p.unitsSold || 0,
        amount: Number((p.revenue || 0).toFixed(2)),
      })),
    });
  } catch (error) {
    return handleControllerError(res, error, "Admin Dashboard Products Error");
  }
};

// GET /api/admin/dashboard/categories
export const getDashboardCategories = async (req, res) => {
  try {
    const createdAtFilter = resolveDateRange(req.query);

    const categoryRows = await OrderItem.aggregate([
      {
        $lookup: {
          from: "orders",
          localField: "order",
          foreignField: "_id",
          as: "orderDoc",
        },
      },
      { $unwind: "$orderDoc" },
      {
        $match: {
          "orderDoc.status": { $nin: EXCLUDED_REVENUE_STATUSES },
          ...(createdAtFilter ? { "orderDoc.createdAt": createdAtFilter } : {}),
        },
      },
      {
        $lookup: {
          from: "products",
          localField: "product",
          foreignField: "_id",
          as: "productDoc",
        },
      },
      {
        $unwind: {
          path: "$productDoc",
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $lookup: {
          from: "categories",
          localField: "productDoc.category",
          foreignField: "_id",
          as: "categoryDoc",
        },
      },
      {
        $unwind: {
          path: "$categoryDoc",
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $group: {
          _id: { $ifNull: ["$categoryDoc.name", "Uncategorized"] },
          count: { $sum: { $ifNull: ["$quantity", 0] } },
          amount: {
            $sum: {
              $max: [
                0,
                {
                  $subtract: [
                    {
                      $multiply: [
                        { $ifNull: ["$price", 0] },
                        { $ifNull: ["$quantity", 1] },
                      ],
                    },
                    { $ifNull: ["$discount", 0] },
                  ],
                },
              ],
            },
          },
        },
      },
      { $sort: { amount: -1 } },
    ]);

    res.json({
      success: true,
      categories: (categoryRows || []).map((c) => ({
        category: c._id || "Uncategorized",
        count: c.count || 0,
        amount: Number((c.amount || 0).toFixed(2)),
      })),
    });
  } catch (error) {
    return handleControllerError(res, error, "Admin Dashboard Categories Error");
  }
};
