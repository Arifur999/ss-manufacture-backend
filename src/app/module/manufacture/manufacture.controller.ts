import { Request, Response } from "express";
import status from "http-status";
import { IRequestUser } from "../../interfaces/requestUser.interface.js";
import catchAsync from "../../shared/catchAsync.js";
import { parseListOptions, paginationMeta } from "../../shared/listQuery.js";
import { sendResponse } from "../../shared/sendResponse.js";
import { ManufactureService } from "./manufacture.service.js";

const getManufactureSummary = catchAsync(async (req: Request, res: Response) => {
    const result = await ManufactureService.getManufactureSummary(req.user as IRequestUser, {
        from: req.query.from,
        to: req.query.to,
    });
    sendResponse(res, {
        success: true,
        httpStatus: status.OK,
        message: "Manufacture summary retrieved successfully",
        data: result,
    });
});

const previewManufacture = catchAsync(async (req: Request, res: Response) => {
    const result = await ManufactureService.previewManufacture(req.body, req.user as IRequestUser);
    sendResponse(res, {
        success: true,
        httpStatus: status.OK,
        message: "Material cost worked out",
        data: result,
    });
});

const createManufacture = catchAsync(async (req: Request, res: Response) => {
    const result = await ManufactureService.createManufacture(req.body, req.user as IRequestUser);
    sendResponse(res, {
        success: true,
        httpStatus: status.CREATED,
        message: "Product built and added to inventory",
        data: result,
    });
});

const getAllManufactures = catchAsync(async (req: Request, res: Response) => {
    const options = parseListOptions(req.query as Record<string, unknown>);
    const { rows, total } = await ManufactureService.getAllManufactures(req.user as IRequestUser, options);
    sendResponse(res, {
        success: true,
        httpStatus: status.OK,
        message: "Builds retrieved successfully",
        data: rows,
        meta: paginationMeta(options, total),
    });
});

const getManufactureById = catchAsync(async (req: Request, res: Response) => {
    const result = await ManufactureService.getManufactureById(req.params.id as string, req.user as IRequestUser);
    sendResponse(res, {
        success: true,
        httpStatus: status.OK,
        message: "Build retrieved successfully",
        data: result,
    });
});

const getLastRecipe = catchAsync(async (req: Request, res: Response) => {
    const result = await ManufactureService.getLastRecipe(req.params.productId as string, req.user as IRequestUser);
    sendResponse(res, {
        success: true,
        httpStatus: status.OK,
        message: result ? "Last build found" : "This product has not been built before",
        data: result,
    });
});

const deleteManufacture = catchAsync(async (req: Request, res: Response) => {
    const result = await ManufactureService.deleteManufacture(req.params.id as string, req.user as IRequestUser);
    sendResponse(res, {
        success: true,
        httpStatus: status.OK,
        message: "Build undone - materials returned to stock",
        data: result,
    });
});

export const ManufactureController = {
    getManufactureSummary,
    previewManufacture,
    createManufacture,
    getAllManufactures,
    getManufactureById,
    getLastRecipe,
    deleteManufacture,
};
