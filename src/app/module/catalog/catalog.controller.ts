import { Request, Response } from "express";
import status from "http-status";
import { IRequestUser } from "../../interfaces/requestUser.interface.js";
import catchAsync from "../../shared/catchAsync.js";
import { sendResponse } from "../../shared/sendResponse.js";
import { CatalogService } from "./catalog.service.js";

const getShareLink = catchAsync(async (req: Request, res: Response) => {
    const result = await CatalogService.getShareLink(req.user as IRequestUser);
    sendResponse(res, { success: true, httpStatus: status.OK, message: "Product link retrieved", data: result });
});

const createShareLink = catchAsync(async (req: Request, res: Response) => {
    const result = await CatalogService.createShareLink(req.user as IRequestUser);
    sendResponse(res, { success: true, httpStatus: status.OK, message: "Product link ready", data: result });
});

const stopShareLink = catchAsync(async (req: Request, res: Response) => {
    const result = await CatalogService.stopShareLink(req.user as IRequestUser);
    sendResponse(res, { success: true, httpStatus: status.OK, message: "Product link turned off", data: result });
});

const getPublicCatalog = catchAsync(async (req: Request, res: Response) => {
    const result = await CatalogService.getPublicCatalog(req.params.token);
    // Prices change; a customer reopening the link should see today's.
    res.setHeader("Cache-Control", "no-store");
    sendResponse(res, { success: true, httpStatus: status.OK, message: "Products retrieved", data: result });
});

export const CatalogController = { getShareLink, createShareLink, stopShareLink, getPublicCatalog };
